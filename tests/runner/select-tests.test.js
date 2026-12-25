import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  appendCaptureTail,
  collectHostTelemetry,
  createPrefixedWriter,
  detectResourceErrors,
  parseOnlySpec,
  parseRunnerArgs,
  runTier2LptPool,
} from './run-tests.js';
import {
  buildImportGraph,
  classifyTests,
  detectChangedFiles,
  discoverTests,
  evaluateTwoSidedMerge,
  extractFixtureReferences,
  extractRelativeImports,
  normalizeRepoPath,
  parseGitNameStatusZ,
  resolveSelection,
  selectTests,
  TIER2_LPT_ORDER,
} from './select-tests.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const POST_SPLIT_TESTS = [
  'tests/baseline.test.js',
  'tests/hygiene.test.js',
  'tests/blocks/code-copy-browser.test.js',
  'tests/blocks/content.test.js',
  'tests/blocks/custom-block-browser.e2e.test.js',
  'tests/blocks/local-e2e.test.js',
  'tests/blocks/registry.test.js',
  'tests/blocks/schema.test.js',
  'tests/blocks/staging.test.js',
  'tests/blocks/views.test.js',
  'tests/build/blocks-theme.e2e.test.js',
  'tests/build/e2e.test.js',
  'tests/build/gd14-metadata-discovery.e2e.test.js',
  'tests/build/gd14-metadata-discovery.test.js',
  'tests/build/redirects.test.js',
  'tests/build/unit.test.js',
  'tests/cli/check.test.js',
  'tests/cli/cli.test.js',
  'tests/cli/e2e-check-preview.test.js',
  'tests/cli/help.test.js',
  'tests/cli/preview.test.js',
  'tests/cli/progress-wiring.test.js',
  'tests/cli/progress.test.js',
  'tests/config/config.test.js',
  'tests/config/v1.1-config.test.js',
  'tests/content/aliases.test.js',
  'tests/content/conversion.test.js',
  'tests/content/graph.test.js',
  'tests/content/metadata-v1.1.test.js',
  'tests/content/metadata.test.js',
  'tests/content/patch.test.js',
  'tests/content/regressions.test.js',
  'tests/content/roundtrip.test.js',
  'tests/deploy/folder-adapter.test.js',
  'tests/deploy/orchestrator.test.js',
  'tests/deploy/redirects.test.js',
  'tests/deploy/rsync-adapter.test.js',
  'tests/deploy/sftp-adapter.test.js',
  'tests/playground/baseline-unit.test.js',
  'tests/playground/editor-browser.test.js',
  'tests/playground/gateway-static.test.js',
  'tests/playground/gd14-live-e2e.test.js',
  'tests/playground/gd29-refresh-browser.test.js',
  'tests/playground/ids-plugins-ipc.test.js',
  'tests/playground/live-integration.test.js',
  'tests/playground/live-refresh-unit.test.js',
  'tests/playground/plugin-compat.e2e.test.js',
  'tests/playground/rename-impact.test.js',
  'tests/playground/wp-baseline.e2e.test.js',
  'tests/playground/writer-preview-browser.test.js',
  'tests/playground/writer-preview-http.test.js',
  'tests/playground/writer-preview-parity.e2e.test.js',
  'tests/playground/writer-preview-unit.test.js',
  'tests/public-docs/docs-build.e2e.test.js',
  'tests/public-docs/marketing-build.e2e.test.js',
  'tests/public-docs/sites.test.js',
  'tests/runner/select-tests.test.js',
  'tests/skill/skill-build.e2e.test.js',
  'tests/skill/skill.test.js',
  'tests/theme/theme-compat.e2e.test.js',
  'tests/theme/theme-live.e2e.test.js',
  'tests/theme/theme.test.js',
  'tests/wp-bridge/bridge.test.js',
  'tests/wp-bridge/document-metadata.test.js',
  'tests/wp-bridge/rename-impact.test.js',
  'tests/wp-bridge/writer-preview.test.js',
];

const PRE_SPLIT_TESTS = POST_SPLIT_TESTS.filter(
  (t) =>
    t !== 'tests/hygiene.test.js' &&
    t !== 'tests/blocks/code-copy-browser.test.js' &&
    t !== 'tests/cli/help.test.js' &&
    t !== 'tests/cli/progress.test.js' &&
    t !== 'tests/cli/progress-wiring.test.js' &&
    t !== 'tests/playground/baseline-unit.test.js' &&
    t !== 'tests/playground/gateway-static.test.js' &&
    t !== 'tests/playground/writer-preview-browser.test.js' &&
    t !== 'tests/playground/writer-preview-http.test.js' &&
    t !== 'tests/playground/writer-preview-parity.e2e.test.js' &&
    t !== 'tests/playground/writer-preview-unit.test.js' &&
    t !== 'tests/wp-bridge/writer-preview.test.js' &&
    !t.endsWith('.e2e.test.js'),
);

function emptyGraph() {
  return { imports: new Map(), importers: new Map(), fixtureUsers: new Map() };
}

const activeTestTempDirs = new Set();

process.on('exit', () => {
  for (const dir of [...activeTestTempDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit.
    }
  }
});

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  activeTestTempDirs.add(dir);
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      activeTestTempDirs.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    });
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function makeBufStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    toString() {
      return out;
    },
  };
}

test('classifyTests handles both post-split LPT ordering and pre-split legacy files', () => {
  const post = classifyTests(POST_SPLIT_TESTS);
  assert.deepEqual(post.tier2, [...TIER2_LPT_ORDER]);
  assert.ok(post.tier1.includes('tests/theme/theme.test.js'));
  assert.ok(post.tier1.includes('tests/public-docs/sites.test.js'));
  assert.ok(post.tier1.includes('tests/skill/skill.test.js'));
  assert.ok(post.tier1.includes('tests/build/gd14-metadata-discovery.test.js'));
  assert.ok(post.tier1.includes('tests/playground/baseline-unit.test.js'));
  assert.ok(post.tier1.includes('tests/playground/gateway-static.test.js'));
  assert.ok(post.tier1.includes('tests/runner/select-tests.test.js'));
  assert.ok(post.tier2.includes('tests/playground/wp-baseline.e2e.test.js'));

  const pre = classifyTests(PRE_SPLIT_TESTS);
  assert.ok(pre.tier2.includes('tests/build/gd14-metadata-discovery.test.js'));
  assert.ok(pre.tier2.includes('tests/public-docs/sites.test.js'));
  assert.ok(pre.tier2.includes('tests/skill/skill.test.js'));
  assert.ok(pre.tier2.includes('tests/theme/theme.test.js'));
  assert.equal(pre.tier2[0], 'tests/playground/gd29-refresh-browser.test.js');
  assert.equal(pre.tier2[pre.tier2.length - 1], 'tests/theme/theme.test.js');
});

test('selectTests manifest rules isolate internal, public, CLI, deploy, theme, blocks, build, playground, and content changes', () => {
  const g = emptyGraph();
  const sel = (files, allTests = POST_SPLIT_TESTS, importGraph = g) =>
    selectTests({ mode: 'select', changedFiles: files, allTests, importGraph });

  // Internal-only: baseline + hygiene only
  for (const p of [
    'internal-docs/feature-requests/note.md',
    '.paseo/engineers/test-architect/memory.md',
    'AGENTS.md',
    'CLAUDE.md',
    'paseo.json',
  ]) {
    const r = sel([p]);
    assert.equal(r.mode, 'select', p);
    assert.deepEqual(r.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js'], p);
    assert.deepEqual(r.tier2, [], p);
  }

  // Root public/legal
  for (const p of ['README.md', 'LICENSE']) {
    const r = sel([p]);
    assert.equal(r.mode, 'select');
    assert.deepEqual(r.tier1, [
      'tests/baseline.test.js',
      'tests/hygiene.test.js',
      'tests/playground/ids-plugins-ipc.test.js',
      'tests/public-docs/sites.test.js',
    ]);
    assert.deepEqual(r.tier2, []);
  }

  // Marketing site
  const mkt = sel(['public-docs/marketing/docs/pages/index.md']);
  assert.deepEqual(mkt.tier1, [
    'tests/baseline.test.js',
    'tests/cli/check.test.js',
    'tests/hygiene.test.js',
    'tests/public-docs/sites.test.js',
  ]);
  assert.deepEqual(mkt.tier2, [
    'tests/public-docs/marketing-build.e2e.test.js',
  ]);

  // Docs site
  const docs = sel(['public-docs/docs/docs/pages/getting-started/index.md']);
  assert.ok(docs.tier1.includes('tests/public-docs/sites.test.js'));
  assert.ok(docs.tier1.includes('tests/cli/check.test.js'));
  assert.ok(docs.tier1.includes('tests/skill/skill.test.js'));
  assert.deepEqual(docs.tier2, ['tests/public-docs/docs-build.e2e.test.js']);

  // Bundled skill (GD-29 guidance control 015c2de union)
  const guidance015 = sel([
    'public-docs/docs/docs/pages/agent-skill/index.md',
    'public-docs/docs/docs/pages/authoring/index.md',
    'public-docs/docs/docs/pages/getting-started/index.md',
    'skills/gutendocs/SKILL.md',
  ]);
  assert.ok(guidance015.tier1.includes('tests/skill/skill.test.js'));
  assert.ok(guidance015.tier1.includes('tests/cli/cli.test.js'));
  assert.ok(guidance015.tier1.includes('tests/cli/check.test.js'));
  assert.ok(guidance015.tier1.includes('tests/public-docs/sites.test.js'));
  assert.deepEqual(guidance015.tier2, [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);
  assert.ok(guidance015.omittedTier2Groups.length > 0);

  // bin/dev and bin/deploy
  const dev = sel(['bin/dev']);
  assert.deepEqual(dev.tier2, []);
  assert.ok(dev.tier1.includes('tests/public-docs/sites.test.js'));
  const depScript = sel(['bin/deploy']);
  assert.deepEqual(depScript.tier2, [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
  ]);

  // CLI help: 0 Tier 2 Playground boots
  const cliHelp = sel(['src/cli/help.js']);
  assert.equal(cliHelp.mode, 'select');
  assert.deepEqual(cliHelp.tier2, []);
  assert.ok(cliHelp.tier1.includes('tests/cli/help.test.js'));
  assert.ok(cliHelp.tier1.includes('tests/cli/cli.test.js'));
  assert.ok(cliHelp.tier1.includes('tests/skill/skill.test.js'));

  // CLI init
  const cliInit = sel(['src/cli/commands/init.js']);
  assert.deepEqual(cliInit.tier2, ['tests/build/gd14-metadata-discovery.e2e.test.js']);
  assert.ok(cliInit.tier1.includes('tests/cli/help.test.js'));
  assert.ok(cliInit.tier1.includes('tests/skill/skill.test.js'));

  // CLI check
  const cliCheck = sel(['src/cli/commands/check.js']);
  assert.ok(cliCheck.tier1.includes('tests/cli/check.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/cli/progress.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/cli/progress-wiring.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/content/graph.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/content/roundtrip.test.js'));
  assert.deepEqual(cliCheck.tier2, ['tests/cli/e2e-check-preview.test.js']);

  // CLI preview
  const cliPreview = sel(['src/cli/commands/preview.js']);
  assert.deepEqual(cliPreview.tier1, [
    'tests/baseline.test.js',
    'tests/cli/cli.test.js',
    'tests/cli/help.test.js',
    'tests/cli/preview.test.js',
    'tests/hygiene.test.js',
    'tests/playground/writer-preview-http.test.js',
  ]);
  assert.deepEqual(cliPreview.tier2, ['tests/cli/e2e-check-preview.test.js']);

  // CLI build
  const cliBuild = sel(['src/cli/commands/build.js']);
  assert.ok(cliBuild.tier1.includes('tests/build/unit.test.js'));
  assert.ok(cliBuild.tier1.includes('tests/cli/cli.test.js'));
  assert.deepEqual(cliBuild.tier2, [
    'tests/build/e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);

  // CLI edit
  const cliEdit = sel(['src/cli/commands/edit.js']);
  assert.ok(cliEdit.tier1.includes('tests/playground/live-refresh-unit.test.js'));
  assert.deepEqual(cliEdit.tier2, [
    'tests/playground/writer-preview-browser.test.js',
    'tests/playground/live-integration.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
  ]);

  // CLI index / progress
  for (const p of ['src/cli/index.js', 'src/cli/progress.js']) {
    const r = sel([p]);
    assert.equal(r.tier1.length, classifyTests(POST_SPLIT_TESTS).tier1.length);
    assert.deepEqual(r.tier2, [
      'tests/build/e2e.test.js',
      'tests/build/blocks-theme.e2e.test.js',
      'tests/playground/live-integration.test.js',
      'tests/cli/e2e-check-preview.test.js',
      'tests/build/gd14-metadata-discovery.e2e.test.js',
      'tests/public-docs/docs-build.e2e.test.js',
      'tests/skill/skill-build.e2e.test.js',
    ]);
  }

  // Deploy non-manifest vs manifest/index
  const depAdapter = sel(['src/deploy/adapters/sftp.js']);
  assert.ok(depAdapter.tier1.includes('tests/deploy/sftp-adapter.test.js'));
  assert.ok(depAdapter.tier1.includes('tests/build/redirects.test.js'));
  assert.ok(depAdapter.tier1.includes('tests/config/v1.1-config.test.js'));
  assert.ok(depAdapter.tier1.includes('tests/cli/progress-wiring.test.js'));
  assert.deepEqual(depAdapter.tier2, []);

  const depManifest = sel(['src/deploy/manifest.js']);
  assert.deepEqual(depManifest.tier2, ['tests/build/e2e.test.js']);
  const depBarrel = sel(['src/deploy/index.js']);
  assert.deepEqual(depBarrel.tier2, ['tests/build/e2e.test.js']);

  // Theme (bundled docs theme only; marketing uses standalone landing theme)
  const theme = sel(['src/theme/theme.json']);
  assert.ok(theme.tier1.includes('tests/theme/theme.test.js'));
  assert.ok(theme.tier1.includes('tests/build/unit.test.js'));
  assert.ok(theme.tier1.includes('tests/build/redirects.test.js'));
  assert.ok(theme.tier1.includes('tests/public-docs/sites.test.js'));
  assert.deepEqual(theme.tier2, [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/theme/theme-live.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);

  // Blocks (editor-only script)
  const blocks = sel(['src/blocks/callout/editor.js']);
  assert.ok(blocks.tier1.includes('tests/blocks/content.test.js'));
  assert.ok(blocks.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(blocks.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.ok(!blocks.tier1.includes('tests/content/conversion.test.js'));
  assert.deepEqual(blocks.tier2, [
    'tests/playground/editor-browser.test.js',
  ]);

  const blockSchema = sel(['src/blocks/block.schema.json']);
  assert.equal(blockSchema.mode, 'select');
  assert.deepEqual(blockSchema.tier2, []);
  assert.ok(blockSchema.tier1.includes('tests/baseline.test.js'));
  assert.ok(blockSchema.tier1.includes('tests/blocks/schema.test.js'));
  assert.ok(blockSchema.tier1.includes('tests/blocks/staging.test.js'));
  assert.ok(blockSchema.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(blockSchema.tier1.includes('tests/skill/skill.test.js'));
  assert.ok(blockSchema.tier1.includes('tests/public-docs/sites.test.js'));

  // Build
  const build = sel(['src/build/toc.js']);
  assert.ok(build.tier1.includes('tests/build/unit.test.js'));
  assert.ok(build.tier1.includes('tests/deploy/redirects.test.js'));
  assert.ok(build.tier1.includes('tests/cli/preview.test.js'));
  assert.deepEqual(build.tier2, [
    'tests/build/e2e.test.js',
    'tests/playground/writer-preview-parity.e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/gd14-metadata-discovery.e2e.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);

  // Playground narrow vs document-metadata.php build coverage vs shared bootstrap FULL
  const pgNarrow = sel(['src/playground/live-documents.js', 'src/wp-bridge/assets/editor-sync.js', 'src/wp-bridge/includes/reconcile.php']);
  assert.equal(pgNarrow.mode, 'select');
  assert.ok(pgNarrow.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.deepEqual(pgNarrow.tier2, [
    'tests/playground/gd29-refresh-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/playground/writer-preview-browser.test.js',
    'tests/playground/live-integration.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/playground/gd14-live-e2e.test.js',
  ]);
  assert.ok(!pgNarrow.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(!pgNarrow.tier2.includes('tests/build/gd14-metadata-discovery.e2e.test.js'));

  const docMeta = sel(['src/wp-bridge/includes/document-metadata.php']);
  assert.equal(docMeta.mode, 'select');
  assert.deepEqual(docMeta.tier2, [
    'tests/playground/gd29-refresh-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/playground/writer-preview-browser.test.js',
    'tests/build/e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/gd14-metadata-discovery.e2e.test.js',
    'tests/playground/gd14-live-e2e.test.js',
  ]);

  for (const bootstrapFile of [
    'src/playground/baseline.js',
    'src/playground/runner.js',
    'src/playground/wp-version.js',
    'src/playground/plugins.js',
    'src/playground/loopback-guard.js',
    'src/playground/fallback-content.js',
    'src/playground/ids.js',
    'src/playground/index.js',
    'src/wp-bridge/baseline-capture.php',
    'src/wp-bridge/gutendocs-bridge.php',
    'src/wp-bridge/health-probe.php',
    'src/wp-bridge/includes/import.php',
    'src/wp-bridge/LICENSE',
    'src/wp-bridge/README.md',
  ]) {
    const r = sel([bootstrapFile]);
    assert.equal(r.mode, 'full', bootstrapFile);
    assert.equal(r.escalated, true, bootstrapFile);
  }

  const gwSel = sel(['src/playground/gateway.js']);
  assert.equal(gwSel.mode, 'select');
  assert.ok(gwSel.tier1.includes('tests/playground/baseline-unit.test.js'));
  assert.ok(gwSel.tier1.includes('tests/playground/gateway-static.test.js'));
  assert.ok(gwSel.tier2.includes('tests/theme/theme-compat.e2e.test.js'));
  assert.ok(gwSel.tier2.includes('tests/playground/plugin-compat.e2e.test.js'));
  assert.ok(gwSel.tier1.includes('tests/playground/writer-preview-unit.test.js'));
  assert.ok(gwSel.tier1.includes('tests/playground/writer-preview-http.test.js'));
  assert.ok(gwSel.tier2.includes('tests/playground/writer-preview-browser.test.js'));
  assert.ok(gwSel.tier2.includes('tests/playground/writer-preview-parity.e2e.test.js'));

  // GD-38 narrow writer-preview allowlists (do not escalate to FULL or spill into unrelated Tier 2)
  for (const wpFile of [
    'src/playground/writer-preview.js',
    'src/playground/writer-preview-worker.js',
    'src/playground/writer-preview-inputs.js',
    'src/playground/writer-preview-http.js',
    'src/playground/writer-preview-client.js',
  ]) {
    const r = sel([wpFile]);
    assert.equal(r.mode, 'select', wpFile);
    assert.deepEqual(r.tier1, [
      'tests/baseline.test.js',
      'tests/cli/cli.test.js',
      'tests/cli/preview.test.js',
      'tests/hygiene.test.js',
      'tests/playground/gateway-static.test.js',
      'tests/playground/live-refresh-unit.test.js',
      'tests/playground/writer-preview-http.test.js',
      'tests/playground/writer-preview-unit.test.js',
      'tests/wp-bridge/writer-preview.test.js',
    ], wpFile);
    assert.deepEqual(r.tier2, [
      'tests/playground/writer-preview-browser.test.js',
      'tests/playground/writer-preview-parity.e2e.test.js',
    ], wpFile);
  }

  for (const wpBridgeFile of [
    'src/wp-bridge/includes/writer-preview.php',
    'src/wp-bridge/assets/writer-preview.js',
  ]) {
    const r = sel([wpBridgeFile]);
    assert.equal(r.mode, 'select', wpBridgeFile);
    assert.ok(r.tier1.includes('tests/wp-bridge/writer-preview.test.js'), wpBridgeFile);
    assert.ok(r.tier1.includes('tests/playground/writer-preview-http.test.js'), wpBridgeFile);
    assert.ok(r.tier1.includes('tests/playground/writer-preview-unit.test.js'), wpBridgeFile);
    assert.deepEqual(r.tier2, [
      'tests/playground/gd29-refresh-browser.test.js',
      'tests/playground/editor-browser.test.js',
      'tests/playground/writer-preview-browser.test.js',
      'tests/playground/live-integration.test.js',
    ], wpBridgeFile);
  }

  // Unrelated changes select zero writer-preview Tier 2 suites
  for (const unrelated of [
    'internal-docs/architecture/writer-preview.md',
    'src/deploy/adapters/sftp.js',
    'src/cli/help.js',
    'public-docs/marketing/docs/pages/index.md',
    'skills/gutendocs/SKILL.md',
  ]) {
    const r = sel([unrelated]);
    assert.ok(!r.tier2.includes('tests/playground/writer-preview-browser.test.js'), unrelated);
    assert.ok(!r.tier2.includes('tests/playground/writer-preview-parity.e2e.test.js'), unrelated);
  }

  // Content leaf vs core content/config
  const contentCheck = sel(['src/content/check.js']);
  assert.equal(contentCheck.mode, 'select');
  assert.ok(contentCheck.tier1.includes('tests/content/roundtrip.test.js'));
  assert.ok(contentCheck.tier1.includes('tests/cli/check.test.js'));
  assert.deepEqual(contentCheck.tier2, ['tests/cli/e2e-check-preview.test.js']);

  const contentCore = sel(['src/content/markdown.js']);
  assert.equal(contentCore.mode, 'select');
  assert.equal(contentCore.tier1.length, classifyTests(POST_SPLIT_TESTS).tier1.length);
  assert.ok(!contentCore.tier2.includes('tests/theme/theme-live.e2e.test.js'));
  assert.equal(contentCore.tier2.length, TIER2_LPT_ORDER.length - 1);

  const configCore = sel(['src/config/index.js']);
  assert.ok(!configCore.tier2.includes('tests/theme/theme-live.e2e.test.js'));

  // Infra files trigger FULL
  for (const infra of [
    'bin/check',
    'bin/merge',
    'bin/sync-public',
    '.githooks/pre-push',
    'package.json',
    'package-lock.json',
    'tests/runner/select-tests.js',
  ]) {
    const r = sel([infra]);
    assert.equal(r.mode, 'full', infra);
    assert.equal(r.escalated, true, infra);
  }
});

test('selectTests maps split e2e targets cleanly onto pre-split legacy files', () => {
  const pre = selectTests({
    mode: 'select',
    changedFiles: ['public-docs/marketing/docs/pages/index.md'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.deepEqual(pre.tier2, ['tests/public-docs/sites.test.js']);

  const preTheme = selectTests({
    mode: 'select',
    changedFiles: ['src/content/markdown.js'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(!preTheme.tier2.includes('tests/theme/theme.test.js'));

  const preRender = selectTests({
    mode: 'select',
    changedFiles: ['src/blocks/render.js'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(preRender.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(!preRender.tier2.includes('tests/build/blocks-theme.e2e.test.js'));
});

test('static ESM import graph ignores comments/strings and catches real indirect reverse deps without barrel explosion', () => {
  const sample = `
    // import foo from './commented-out.js';
    /* export * from './block-comment.js'; */
    const text = "import fake from './inside-string.js'";
    import { a } from './real-a.js';
    import './side-effect.js';
    export { b } from '../shared/real-b.js';
    const dyn = await import('./dynamic.js');
    const url = new URL('./worker.mjs', import.meta.url);
    const tpl = \`import('./inside-template.js')\`;
  `;
  assert.deepEqual(extractRelativeImports(sample), [
    '../shared/real-b.js',
    './dynamic.js',
    './real-a.js',
    './side-effect.js',
    './worker.mjs',
  ]);

  assert.deepEqual(
    extractFixtureReferences(`path.join(root, 'fixtures', 'nested-docs'); new URL('../fixtures/builtin-blocks/x.md', import.meta.url)`),
    ['tests/fixtures/builtin-blocks', 'tests/fixtures/nested-docs'],
  );

  // Real repo graph check: barrel non-explosion & indirect dependencies
  const realTests = discoverTests(REPO_ROOT);
  const realGraph = buildImportGraph(REPO_ROOT);

  // deploy helper -> all 5 deploy tests
  const deployHelperSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/deploy/helpers.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(deployHelperSel.mode, 'select');
  for (const t of [
    'tests/deploy/folder-adapter.test.js',
    'tests/deploy/orchestrator.test.js',
    'tests/deploy/redirects.test.js',
    'tests/deploy/rsync-adapter.test.js',
    'tests/deploy/sftp-adapter.test.js',
  ]) {
    assert.ok(deployHelperSel.selected.includes(t), `missing ${t}`);
  }

  // compat-fixtures helper -> theme-compat and plugin-compat E2E only
  const compatFixtureSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/helpers/compat-fixtures.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(compatFixtureSel.mode, 'select');
  assert.ok(compatFixtureSel.tier2.includes('tests/theme/theme-compat.e2e.test.js'));
  assert.ok(compatFixtureSel.tier2.includes('tests/playground/plugin-compat.e2e.test.js'));
  assert.ok(!compatFixtureSel.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));

  // theme fixture -> theme, code-copy-browser, build/unit, build/redirects
  const themeFixtureSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/theme/fixture.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(themeFixtureSel.selected.includes('tests/theme/theme.test.js'));
  assert.ok(themeFixtureSel.selected.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(themeFixtureSel.selected.includes('tests/build/unit.test.js'));
  assert.ok(themeFixtureSel.selected.includes('tests/build/redirects.test.js'));

  // build e2e shared helpers -> BOTH split build E2E files
  const buildHelpersSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/build/e2e-helpers.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(buildHelpersSel.mode, 'select');
  assert.ok(buildHelpersSel.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(buildHelpersSel.tier2.includes('tests/build/blocks-theme.e2e.test.js'));

  // src/build/toc.js -> indirectly picked up by tests/content/graph.test.js
  const tocSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/build/toc.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(tocSel.tier1.includes('tests/content/graph.test.js'));

  // src/deploy/manifest.js -> indirectly picked up by tests/build/unit.test.js and tests/cli/preview.test.js
  const manifestSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/deploy/manifest.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(manifestSel.tier1.includes('tests/build/unit.test.js'));
  assert.ok(manifestSel.tier1.includes('tests/cli/preview.test.js'));

  // src/cli/browser.js (unruled file) -> resolved via reverse ESM lookup to edit & preview
  const browserSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/cli/browser.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(browserSel.mode, 'select');
  assert.ok(browserSel.tier1.includes('tests/cli/preview.test.js'));
  assert.ok(browserSel.tier2.includes('tests/playground/live-integration.test.js'));
  assert.ok(browserSel.tier2.includes('tests/cli/e2e-check-preview.test.js'));
  assert.ok(!browserSel.tier2.includes('tests/blocks/local-e2e.test.js'));

  // src/deploy/adapters/sftp.js does NOT explode across barrels into playground browser tests
  const sftpSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/deploy/adapters/sftp.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(sftpSel.tier2.length, 0);

  // GD-38 narrow writer-preview modules stop reverse-edge traversal at gateway.js and edit.js on realGraph
  for (const wpFile of [
    'src/playground/writer-preview.js',
    'src/playground/writer-preview-worker.js',
    'src/playground/writer-preview-inputs.js',
    'src/playground/writer-preview-http.js',
    'src/playground/writer-preview-client.js',
  ]) {
    const wpRealSel = selectTests({
      repoRoot: REPO_ROOT,
      mode: 'select',
      changedFiles: [wpFile],
      allTests: realTests,
      importGraph: realGraph,
    });
    assert.equal(wpRealSel.mode, 'select', `realGraph ${wpFile}`);
    assert.deepEqual(wpRealSel.tier2, [
      'tests/playground/writer-preview-browser.test.js',
      'tests/playground/writer-preview-parity.e2e.test.js',
    ], `realGraph ${wpFile}`);
  }

  // Fixture change selects consumers (nested-docs stays on e2e.test.js, not blocks-theme.e2e.test.js)
  const fixtureSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/fixtures/nested-docs/docs/pages/guide/install.md'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(fixtureSel.mode, 'select');
  assert.ok(fixtureSel.selected.includes('tests/build/e2e.test.js'));
  assert.ok(!fixtureSel.selected.includes('tests/build/blocks-theme.e2e.test.js'));
  assert.ok(fixtureSel.selected.includes('tests/blocks/content.test.js'));
  assert.ok(fixtureSel.selected.includes('tests/content/conversion.test.js'));

  // GD-31 distribution coverage: discovered Tier 1 test, conservative FULL escalation on version/sync-public
  assert.ok(classifyTests(realTests).tier1Set.has('tests/cli/distribution.test.js'));

  const versionSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/cli/version.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(versionSel.mode, 'full');
  assert.ok(versionSel.selected.includes('tests/cli/cli.test.js'));
  assert.ok(versionSel.selected.includes('tests/cli/distribution.test.js'));
  assert.ok(versionSel.selected.includes('tests/baseline.test.js'));

  const syncSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['bin/sync-public'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(syncSel.mode, 'full');
  assert.ok(syncSel.selected.includes('tests/cli/distribution.test.js'));
  assert.ok(syncSel.selected.includes('tests/baseline.test.js'));

  const distTestSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/cli/distribution.test.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(distTestSel.mode, 'select');
  assert.deepEqual(distTestSel.tier1, [
    'tests/baseline.test.js',
    'tests/cli/distribution.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(distTestSel.tier2, []);
});

test('multi-hop test helper (tests/public-docs/helpers.js) and orphan helper fallback work', async () => {
  await withTempDir('gutendocs-sel-helper-', async (dir) => {
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/public-docs/helpers.js', 'export const x = 1;\n');
    writeFile(dir, 'tests/public-docs/sub-helper.js', "import { x } from './helpers.js'; export const y = x;\n");
    writeFile(dir, 'tests/public-docs/sites.test.js', "import { y } from './sub-helper.js';\n");
    writeFile(dir, 'tests/public-docs/orphan.js', 'export const unused = true;\n');

    const sel = selectTests({
      repoRoot: dir,
      mode: 'select',
      changedFiles: ['tests/public-docs/helpers.js'],
    });
    assert.equal(sel.mode, 'select');
    assert.deepEqual(sel.selected, ['tests/baseline.test.js', 'tests/public-docs/sites.test.js']);

    const orphan = selectTests({
      repoRoot: dir,
      mode: 'select',
      changedFiles: ['tests/public-docs/orphan.js'],
    });
    assert.equal(orphan.mode, 'full');
    assert.equal(orphan.fallback, true);
  });
});

test('changed test runs itself (including GD-29 2a2450f and GD-30 73a8aa7 controls) and deletions/renames/combined diffs behave conservatively', () => {
  const gd29Control = selectTests({
    mode: 'select',
    changedFiles: ['tests/playground/gd29-refresh-browser.test.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.deepEqual(gd29Control.tier2, ['tests/playground/gd29-refresh-browser.test.js']);

  const gd30Control = selectTests({
    mode: 'select',
    changedFiles: ['tests/deploy/folder-adapter.test.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(gd30Control.tier1.includes('tests/deploy/folder-adapter.test.js'));
  assert.deepEqual(gd30Control.tier2, []);

  // parseGitNameStatusZ includes BOTH old & new paths for renames, and deleted paths for deletions
  const rawZ = [
    'R100', 'public-docs/marketing/old.md', 'public-docs/docs/new.md',
    'D', 'tests/cli/removed.test.js',
    'M', 'skills/gutendocs/SKILL.md',
    '',
  ].join('\0');
  const parsed = parseGitNameStatusZ(rawZ);
  assert.deepEqual(parsed, [
    'public-docs/docs/new.md',
    'public-docs/marketing/old.md',
    'skills/gutendocs/SKILL.md',
    'tests/cli/removed.test.js',
  ]);

  // Combined diff unions all selections and records deleted tests
  const combined = selectTests({
    mode: 'select',
    changedFiles: parsed,
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.equal(combined.mode, 'select');
  assert.deepEqual(combined.deletedTestFiles, ['tests/cli/removed.test.js']);
  assert.deepEqual(combined.tier2, [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);

  // Single FULL trigger escalates entire combined diff
  const escalated = selectTests({
    mode: 'select',
    changedFiles: ['internal-docs/notes.md', 'src/playground/runner.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.equal(escalated.mode, 'full');
  assert.equal(escalated.escalated, true);

  // Unknown path, empty diff, invalid path, missing git base, thrown error -> FULL fallback
  assert.equal(normalizeRepoPath('../escape.js'), null);
  assert.equal(normalizeRepoPath('/abs/path.js'), null);
  assert.equal(
    selectTests({ mode: 'select', changedFiles: ['totally/unknown.txt'], allTests: POST_SPLIT_TESTS, importGraph: emptyGraph() }).mode,
    'full',
  );
  assert.equal(
    selectTests({ mode: 'select', changedFiles: [], allTests: POST_SPLIT_TESTS, importGraph: emptyGraph() }).fallback,
    true,
  );
  assert.equal(
    selectTests({ mode: 'select', changedFiles: ['../bad.js'], allTests: POST_SPLIT_TESTS, importGraph: emptyGraph() }).fallback,
    true,
  );
  const badBase = resolveSelection({
    repoRoot: REPO_ROOT,
    mode: 'select',
    base: 'does-not-exist-ref-12345',
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.equal(badBase.mode, 'full');
  assert.equal(badBase.fallback, true);
});

test('bin/merge two-sided non-internal escalation works in unit API and real git repo ranges', async () => {
  assert.equal(
    evaluateTwoSidedMerge(['src/cli/help.js'], [['internal-docs/a.md', '.paseo/engineers/po/memory.md']]).escalateToFull,
    false,
  );
  assert.equal(
    evaluateTwoSidedMerge(['README.md'], [['AGENTS.md']]).escalateToFull,
    true,
  );

  await withTempDir('gutendocs-sel-git-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/cli/help.test.js', '');
    writeFile(dir, 'tests/public-docs/sites.test.js', '');
    writeFile(dir, 'tests/playground/ids-plugins-ipc.test.js', '');
    writeFile(dir, 'tests/build/e2e.test.js', '');
    writeFile(dir, 'src/cli/help.js', 'export const help = "v1";\n');
    writeFile(dir, 'internal-docs/log.md', 'start\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    const mb = git(dir, ['rev-parse', 'HEAD']).trim();

    // Branch A touches src/cli/help.js + rename + staged/unstaged check later
    git(dir, ['checkout', '-b', 'branch-a']);
    writeFile(dir, 'src/cli/help.js', 'export const help = "v2";\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'help change']);
    const branchA = git(dir, ['rev-parse', 'HEAD']).trim();

    // Side B1 touches internal-docs only -> stays select
    git(dir, ['checkout', 'main']);
    git(dir, ['checkout', '-b', 'main-internal']);
    writeFile(dir, 'internal-docs/log.md', 'updated\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'internal note']);
    const sideBInternal = git(dir, ['rev-parse', 'HEAD']).trim();

    const oneSided = resolveSelection({
      repoRoot: dir,
      mode: 'select',
      base: `${mb}..${branchA}`,
      extraBases: [`${mb}..${sideBInternal}`],
    });
    assert.equal(oneSided.mode, 'select');
    assert.equal(oneSided.escalated, false);
    assert.ok(oneSided.tier1.includes('tests/cli/help.test.js'));
    assert.equal(oneSided.tier2.length, 0);

    // Side B2 touches README.md (outside internal-docs/ and .paseo/) -> escalates to FULL
    git(dir, ['checkout', 'main']);
    git(dir, ['checkout', '-b', 'main-public']);
    writeFile(dir, 'README.md', '# Updated\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'readme change']);
    const sideBPublic = git(dir, ['rev-parse', 'HEAD']).trim();

    const twoSided = resolveSelection({
      repoRoot: dir,
      mode: 'select',
      base: `${mb}..${branchA}`,
      extraBases: [`${mb}..${sideBPublic}`],
    });
    assert.equal(twoSided.mode, 'full');
    assert.equal(twoSided.escalated, true);
    assert.match(twoSided.fallbackReason, /Both merge sides modified non-internal paths/);

    // Single-ref detection also captures untracked, staged, and renamed files
    git(dir, ['checkout', 'branch-a']);
    git(dir, ['mv', 'internal-docs/log.md', 'internal-docs/log-renamed.md']);
    writeFile(dir, 'unknown-untracked.xyz', 'hi\n');
    const detected = detectChangedFiles({ repoRoot: dir, base: 'main' });
    assert.equal(detected.ok, true);
    assert.ok(detected.files.includes('src/cli/help.js'));
    assert.ok(detected.files.includes('internal-docs/log.md'));
    assert.ok(detected.files.includes('internal-docs/log-renamed.md'));
    assert.ok(detected.files.includes('unknown-untracked.xyz'));
  });
});

test('automatic 2-parent merge detection handles 1-sided, 2-sided, already-pushed, and octopus merges without manual flags', async () => {
  await withTempDir('gutendocs-auto-merge-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/cli/help.test.js', '');
    writeFile(dir, 'tests/public-docs/sites.test.js', '');
    writeFile(dir, 'tests/playground/ids-plugins-ipc.test.js', '');
    writeFile(dir, 'tests/build/e2e.test.js', '');
    writeFile(dir, 'src/cli/help.js', 'export const help = "v1";\n');
    writeFile(dir, 'internal-docs/log.md', 'start\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);

    // Branch A modifies src/cli/help.js
    git(dir, ['checkout', '-b', 'branch-help']);
    writeFile(dir, 'src/cli/help.js', 'export const help = "v2";\n');
    git(dir, ['add', 'src/cli/help.js']);
    git(dir, ['commit', '-m', 'update help']);

    // 1-sided merge: main (origin/main) only modifies internal-docs/log.md
    git(dir, ['checkout', 'main']);
    writeFile(dir, 'internal-docs/log.md', 'updated on main\n');
    git(dir, ['add', 'internal-docs/log.md']);
    git(dir, ['commit', '-m', 'main internal note']);
    const mainInternalSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainInternalSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'branch-help']);

    const autoOneSided = resolveSelection({ repoRoot: dir, mode: 'select' });
    assert.equal(autoOneSided.mode, 'select');
    assert.equal(autoOneSided.escalated, false);
    assert.ok(autoOneSided.tier1.includes('tests/cli/help.test.js'));
    assert.equal(autoOneSided.tier2.length, 0);

    // Already-pushed merge commit (origin/main == HEAD) has empty diff -> falls back to FULL
    const pushedMergeSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', pushedMergeSha]);
    const alreadyPushed = resolveSelection({ repoRoot: dir, mode: 'select' });
    assert.equal(alreadyPushed.mode, 'full');
    assert.equal(alreadyPushed.fallback, true);

    // 2-sided non-internal merge: main modifies README.md, branch-two modifies src/cli/help.js
    git(dir, ['checkout', '-b', 'branch-two']);
    writeFile(dir, 'src/cli/help.js', 'export const help = "v3";\n');
    git(dir, ['add', 'src/cli/help.js']);
    git(dir, ['commit', '-m', 'help v3']);

    git(dir, ['checkout', 'main']);
    writeFile(dir, 'README.md', '# Updated on main\n');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'readme update']);
    const mainPublicSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainPublicSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'branch-two']);

    const autoTwoSided = resolveSelection({ repoRoot: dir, mode: 'select' });
    assert.equal(autoTwoSided.mode, 'full');
    assert.equal(autoTwoSided.escalated, true);
    assert.match(autoTwoSided.fallbackReason, /Both merge sides modified non-internal paths/);

    // Octopus merge (3 parents with HEAD^1 == origin/main) falls back to FULL
    const octoBaseSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['checkout', '-b', 'octo-1', octoBaseSha]);
    writeFile(dir, 'internal-docs/o1.md', '1\n');
    git(dir, ['add', 'internal-docs/o1.md']);
    git(dir, ['commit', '-m', 'o1']);
    git(dir, ['checkout', '-b', 'octo-2', octoBaseSha]);
    writeFile(dir, 'internal-docs/o2.md', '2\n');
    git(dir, ['add', 'internal-docs/o2.md']);
    git(dir, ['commit', '-m', 'o2']);
    git(dir, ['checkout', 'main']);
    git(dir, ['update-ref', 'refs/remotes/origin/main', octoBaseSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'octo-1', 'octo-2']);

    const autoOctopus = resolveSelection({ repoRoot: dir, mode: 'select' });
    assert.equal(autoOctopus.mode, 'full');
    assert.equal(autoOctopus.fallback, true);
    assert.match(autoOctopus.fallbackReason, /Octopus merge/i);
  });
});

test('run-tests.js parses args, executes Tier 2 in strict LPT order, continues by default, honors --fail-fast, and writes timing JSON', async () => {
  const parsed = parseRunnerArgs([
    '--select',
    '--explain',
    '--fail-fast',
    '--hang-timeout-ms=500',
    '--hard-timeout-ms', '2000',
    '--base', 'origin/main',
    '--extra-base=main',
    '--files', 'a.js,b.js',
    '--files=c.js',
    '--test-concurrency=3',
    '--timing-json', 'tmp/timing.json',
    '--test-name-pattern=foo',
  ]);
  assert.equal(parsed.mode, 'select');
  assert.equal(parsed.explain, true);
  assert.equal(parsed.failFast, true);
  assert.equal(parsed.hangTimeoutMs, 500);
  assert.equal(parsed.hardTimeoutMs, 2000);
  assert.equal(parsed.base, 'origin/main');
  assert.deepEqual(parsed.extraBases, ['main']);
  assert.deepEqual(parsed.explicitFiles, ['a.js', 'b.js', 'c.js']);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.timingJson, 'tmp/timing.json');
  assert.deepEqual(parsed.passthroughArgs, ['--test-name-pattern=foo']);
  const retryParsed = parseRunnerArgs(['--retry-run', '20261224-120000-abcdef', '--case', 'f1', '--case=f2']);
  assert.equal(retryParsed.mode, 'retry-run');
  assert.equal(retryParsed.retryRun, '20261224-120000-abcdef');
  assert.deepEqual(retryParsed.caseIds, ['f1', 'f2']);
  assert.equal(parseRunnerArgs(['--retry-failed', '20261224-120000-abcdef']).mode, 'retry-failed');
  const onlyParsed = parseRunnerArgs([
    '--only', 'tests/playground/gd29-refresh-browser.test.js::GD-29 > moved-file rescue',
    '--only=tests/baseline.test.js::dup#2',
    '--slow-case-ms=60000',
  ]);
  assert.equal(onlyParsed.mode, 'only');
  assert.equal(onlyParsed.slowCaseMs, 60_000);
  assert.deepEqual(onlyParsed.onlySpecs, [
    {
      file: 'tests/playground/gd29-refresh-browser.test.js',
      namePath: ['GD-29', 'moved-file rescue'],
      occurrenceOrdinal: 1,
    },
    {
      file: 'tests/baseline.test.js',
      namePath: ['dup'],
      occurrenceOrdinal: 2,
    },
  ]);
  assert.equal(parseRunnerArgs([]).slowCaseMs, 60_000);
  assert.throws(() => parseOnlySpec('missing-separator'));
  assert.throws(() => parseOnlySpec('../escape.test.js::x'));
  assert.throws(() => parseRunnerArgs(['--only', 'tests/a.test.js::x', '--full']));
  assert.throws(() => parseRunnerArgs(['--only', 'tests/a.test.js::x', '--explain']));
  assert.throws(() => parseRunnerArgs(['--only', 'tests/a.test.js::x', '--case', 'f1']));
  assert.throws(() => parseRunnerArgs(['--slow-case-ms=0']));
  assert.throws(() => parseRunnerArgs(['--full', '--select']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc', '--full']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc', '--explain']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc']));
  assert.throws(() => parseRunnerArgs(['--case', 'f1']));
  assert.throws(() => parseRunnerArgs(['--concurrency=0']));
  assert.throws(() => parseRunnerArgs(['--hang-timeout-ms=0']));
  assert.throws(() => parseRunnerArgs(['--files=']));

  // LPT pool preserves exact passed order (not alphabetical)
  const started = [];
  const poolRes = await runTier2LptPool({
    repoRoot: REPO_ROOT,
    files: [
      'tests/playground/gd29-refresh-browser.test.js',
      'tests/blocks/local-e2e.test.js',
      'tests/build/e2e.test.js',
    ],
    concurrency: 1,
    stdout: makeBufStream(),
    stderr: makeBufStream(),
    runOne: async (_root, args) => {
      started.push(args[args.length - 1]);
      return { exitCode: 0, durationMs: 5, output: '' };
    },
  });
  assert.deepEqual(started, [
    'tests/playground/gd29-refresh-browser.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/build/e2e.test.js',
  ]);
  assert.equal(poolRes.failed.length, 0);

  // Real subprocess run-tests.js: continues into Tier 2 by default after Tier 1 failure,
  // and skips Tier 2 only when explicit --fail-fast is passed.
  await withTempDir('gutendocs-runner-exec-', async (dir) => {
    const sentinel = path.join(dir, 'tier2-ran');
    const timingDefault = path.join(dir, 'out', 'timing-default.json');
    const timingFast = path.join(dir, 'out', 'timing-failfast.json');
    writeFile(dir, 'package.json', JSON.stringify({ type: 'module' }));
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('fail', () => { throw new Error('boom'); });\n`);
    writeFile(dir, 'tests/build/e2e.test.js', `import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('sentinel', () => { writeFileSync(${JSON.stringify(sentinel)}, 'ran'); });\n`);

    const env = { ...process.env, GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') };
    const defaultProc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tests/runner/run-tests.js'), '--full', '--repo-root', dir, '--timing-json', timingDefault, '--test-concurrency=1'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(defaultProc.status, 0);
    assert.equal(existsSync(sentinel), true, 'Tier 2 must still run by default after Tier 1 failure');
    const dTiming = JSON.parse(readFileSync(timingDefault, 'utf8'));
    assert.equal(dTiming.tier2.skipped, false);
    assert.equal(dTiming.exitCode, defaultProc.status);

    rmSync(sentinel, { force: true });
    const ffProc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tests/runner/run-tests.js'), '--full', '--fail-fast', '--repo-root', dir, '--timing-json', timingFast, '--test-concurrency=1'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(ffProc.status, 0);
    assert.equal(existsSync(sentinel), false, 'Tier 2 must be skipped when explicit --fail-fast is set');
    const fTiming = JSON.parse(readFileSync(timingFast, 'utf8'));
    assert.equal(fTiming.tier2.skipped, true);
    assert.equal(fTiming.exitCode, ffProc.status);
  });
});

test('resource error detector and host telemetry report diagnostics while always failing closed', async () => {
  const cases = [
    ['EMFILE: too many open files, watch', 'EMFILE'],
    ['ENFILE: file table overflow', 'ENFILE'],
    ['ENOSPC: System limit for number of file watchers reached', 'ENOSPC'],
    ['FATAL ERROR: JavaScript heap out of memory', 'ENOMEM'],
    ['Error: spawn EAGAIN resource temporarily unavailable', 'EAGAIN'],
    ['killed by signal SIGKILL (OOM-kill)', 'SIGKILL'],
    ["Error: Failed to launch the browser process\nDevToolsActivePort file doesn't exist", 'BROWSER_SPAWN'],
  ];
  for (const [sample, expectedCode] of cases) {
    const hits = detectResourceErrors(sample);
    assert.ok(hits.some((h) => h.code === expectedCode), `expected ${expectedCode} for ${sample}`);
  }
  assert.deepEqual(detectResourceErrors('AssertionError: expected 1 to equal 2'), []);

  // Rolling tail capture keeps late resource errors beyond the 2 MB window
  const bigPrefix = 'x'.repeat(2 * 1024 * 1024 + 256);
  const tailed = appendCaptureTail(bigPrefix, '\nEMFILE: too many open files\n');
  assert.equal(tailed.length, 2 * 1024 * 1024);
  assert.ok(detectResourceErrors(tailed).some((h) => h.code === 'EMFILE'));

  // Line-buffered prefixed writer never inserts [label] mid-line across partial chunks
  const sink = makeBufStream();
  const writer = createPrefixedWriter(sink, 'worker.test.js');
  writer.write('hello ');
  writer.write('world\nsecond ');
  writer.write('partial');
  assert.equal(sink.toString(), '[worker.test.js] hello world\n');
  writer.flush();
  assert.equal(sink.toString(), '[worker.test.js] hello world\n[worker.test.js] second partial\n');

  const mockTelemetry = collectHostTelemetry({
    platform: 'linux',
    readFileSync: (p) => {
      if (p.endsWith('max_user_instances')) return '128\n';
      if (p.endsWith('max_user_watches')) return '524288\n';
      if (p.endsWith('max_queued_events')) return '16384\n';
      if (p === '/proc/self/limits') return 'Limit Soft Hard\nMax open files 1024 1048576 files\n';
      throw new Error('ENOENT');
    },
    readdirSync: (p) => {
      if (p === '/proc') return ['100', 'self'];
      if (p === '/proc/100/fd') return ['3', '4'];
      return [];
    },
    readlinkSync: (p) => (p.endsWith('/3') ? 'anon_inode:inotify' : '/dev/null'),
    loadavg: () => [1.234, 0.5, 0.25],
    freemem: () => 4096 * 1024 * 1024,
    totalmem: () => 8192 * 1024 * 1024,
  });
  assert.equal(mockTelemetry.inotify.maxUserInstances, 128);
  assert.equal(mockTelemetry.inotify.activeUserInotifyFds, 1);
  assert.match(mockTelemetry.maxOpenFiles, /1024 1048576/);

  // Real failing test emitting EMFILE MUST fail closed AND print telemetry
  await withTempDir('gutendocs-emfile-', async (dir) => {
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('emfile', () => { const e = new Error('too many open files'); e.code = 'EMFILE'; throw e; });\n`);
    const proc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tests/runner/run-tests.js'), '--full', '--repo-root', dir, '--test-concurrency=1'],
      { encoding: 'utf8', env: { ...process.env, GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') } },
    );
    assert.notEqual(proc.status, 0, 'EMFILE must fail closed');
    assert.match(proc.stderr, /Host resource error detected/);
    assert.match(proc.stderr, /EMFILE/);
  });

  // Child killed by SIGKILL surfaces SIGKILL telemetry while failing closed
  // Use --test-isolation=none so the test process itself receives SIGKILL directly from the OS.
  await withTempDir('gutendocs-sigkill-', async (dir) => {
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('oom', () => { process.kill(process.pid, 'SIGKILL'); });\n`);
    const proc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tests/runner/run-tests.js'), '--full', '--repo-root', dir, '--test-concurrency=1', '--test-isolation=none'],
      { encoding: 'utf8', env: { ...process.env, GUTENDOCS_RUN_STORE_DIR: path.join(dir, 'runs') } },
    );
    assert.notEqual(proc.status, 0, 'SIGKILL must fail closed');
    assert.match(proc.stdout, /signal SIGKILL/);
    assert.match(proc.stderr, /Host resource error detected/);
    assert.match(proc.stderr, /SIGKILL/);
  });
});

const hasInternalBinScripts = ['bin/check', 'bin/sync-public', '.githooks/pre-push'].every((rel) =>
  existsSync(path.join(REPO_ROOT, rel)),
);

test('bin/check --explain is read-only while --fast and failed re-check clear .git/check-passed and block pre-push', { skip: !hasInternalBinScripts }, async () => {
  const runPrePush = (dir, sha) =>
    spawnSync('bash', ['.githooks/pre-push'], {
      cwd: dir,
      input: `refs/heads/main ${sha} refs/heads/main 0000000000000000000000000000000000000000\n`,
      encoding: 'utf8',
    });

  await withTempDir('gutendocs-bin-check-stamp-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'LICENSE', 'Business Source License 1.1\n');
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'AGENTS.md', '# Agents\n');
    symlinkSync('AGENTS.md', path.join(dir, 'CLAUDE.md'));
    writeFile(dir, 'paseo.json', '{}\n');
    writeFile(dir, '.paseo/engineers.json', '{}\n');
    writeFile(dir, 'src/wp-bridge/LICENSE', 'GNU GENERAL PUBLIC LICENSE\n');
    writeFile(dir, 'skills/gutendocs/SKILL.md', '---\nname: gutendocs\ndescription: Temporary test skill.\n---\n');
    writeFile(dir, 'src/cli/index.js', '#!/usr/bin/env node\n');
    chmodSync(path.join(dir, 'src/cli/index.js'), 0o755);
    const syntheticPkg = {
      name: '@presswow/gutendocs',
      version: '0.0.0',
      type: 'module',
      license: 'SEE LICENSE IN LICENSE',
      publishConfig: { access: 'public' },
      engines: { node: '>=24.18.0', npm: '>=11.16.0' },
      bin: { gutendocs: 'src/cli/index.js' },
      files: ['src/', 'skills/', 'LICENSE', 'README.md'],
      scripts: { test: 'node tests/runner/run-tests.js --full' },
    };
    writeFile(dir, 'package.json', JSON.stringify(syntheticPkg, null, 2));
    writeFile(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: syntheticPkg.name,
        version: syntheticPkg.version,
        lockfileVersion: 3,
        packages: { '': { name: syntheticPkg.name, version: syntheticPkg.version, engines: syntheticPkg.engines } },
      }, null, 2),
    );
    writeFile(dir, 'node_modules/.package-lock.json', '{}\n');
    const futureSec = Date.now() / 1000 + 60;
    utimesSync(path.join(dir, 'node_modules/.package-lock.json'), futureSec, futureSec);
    const tier1Marker = path.join(dir, 'tier1-ran');
    writeFile(dir, 'tests/baseline.test.js', `import assert from 'node:assert/strict'; import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('ok', () => { writeFileSync(${JSON.stringify(tier1Marker)}, 'ran'); assert.equal(1, 1); });\n`);
    const sentinel = path.join(dir, 'tier2-must-not-run');
    writeFile(dir, 'tests/build/e2e.test.js', `import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('bad', () => { writeFileSync(${JSON.stringify(sentinel)}, 'ran'); throw new Error('must not run'); });\n`);

    for (const rel of [
      'bin/check',
      'bin/sync-public',
      '.githooks/pre-push',
      'tests/runner/select-tests.js',
      'tests/runner/run-tests.js',
      'tests/runner/run-store.js',
      'tests/runner/check-cache.js',
      'tests/runner/case-reporter.mjs',
      'tests/runner/case-filter.mjs',
    ]) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
    }
    chmodSync(path.join(dir, 'bin/check'), 0o755);
    chmodSync(path.join(dir, 'bin/sync-public'), 0o755);
    chmodSync(path.join(dir, '.githooks/pre-push'), 0o755);

    writeFile(dir, '.gitignore', 'node_modules/\ntier1-ran\ntier2-must-not-run\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    const head = git(dir, ['rev-parse', 'HEAD']).trim();
    const stampPath = path.join(dir, '.git', 'check-passed');

    // (a) --explain on an unstamped commit creates no stamp and pre-push rejects
    const explainUnstamped = spawnSync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(explainUnstamped.status, 0, explainUnstamped.stderr);
    assert.match(explainUnstamped.stdout, /mode=select/);
    assert.equal(existsSync(stampPath), false, '--explain must not create .git/check-passed');
    assert.equal(existsSync(sentinel), false, '--explain must not execute tests');
    const prePushUnstamped = runPrePush(dir, head);
    assert.notEqual(prePushUnstamped.status, 0);
    assert.match(prePushUnstamped.stderr, /Run \.\/bin\/check on a clean commit before pushing/);

    // (b) --explain (and explicit --full --explain) on a stamped unchanged HEAD preserves the exact stamp
    writeFileSync(stampPath, `${head}\n`, 'utf8');
    const explainStamped = spawnSync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(explainStamped.status, 0, explainStamped.stderr);
    assert.match(explainStamped.stdout, /mode=select/);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head, '--explain must preserve valid exact-commit stamp');
    assert.equal(existsSync(sentinel), false, '--explain must not execute tests');
    assert.equal(runPrePush(dir, head).status, 0, 'pre-push must still accept preserved exact-commit stamp');

    const explainFullProc = spawnSync('bash', ['bin/check', '--full', '--explain'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(explainFullProc.status, 0, explainFullProc.stderr);
    assert.match(explainFullProc.stdout, /mode=full/);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head, '--full --explain must preserve valid exact-commit stamp');
    assert.equal(runPrePush(dir, head).status, 0);

    // (c) --explain with a stale previous-commit stamp never grants a valid stamp for new HEAD
    git(dir, ['checkout', '-b', 'feature']);
    writeFile(dir, 'AGENTS.md', '# Agents updated\n');
    git(dir, ['add', 'AGENTS.md']);
    git(dir, ['commit', '-m', 'update agents']);
    const secondHead = git(dir, ['rev-parse', 'HEAD']).trim();
    assert.notEqual(secondHead, head);
    const explainStale = spawnSync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(explainStale.status, 0, explainStale.stderr);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head, '--explain must not upgrade stale stamp');
    const prePushStale = runPrePush(dir, secondHead);
    assert.notEqual(prePushStale.status, 0);
    assert.match(prePushStale.stderr, /Run \.\/bin\/check on a clean commit before pushing/);

    // Default bare bin/check runs --select (skips Tier 2 sentinel for AGENTS.md-only branch diff),
    // stamps secondHead, and pre-push accepts; explicit --full still runs Tier 2 sentinel and fails.
    rmSync(tier1Marker, { force: true });
    rmSync(sentinel, { force: true });
    const defaultSelectProc = spawnSync('bash', ['bin/check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(defaultSelectProc.status, 0, defaultSelectProc.stderr + defaultSelectProc.stdout);
    assert.match(defaultSelectProc.stdout, /mode=select/);
    assert.equal(existsSync(tier1Marker), true, 'default bin/check must run Tier 1');
    assert.equal(existsSync(sentinel), false, 'default bin/check must skip unrelated Tier 2 for AGENTS.md-only diff');
    assert.equal(readFileSync(stampPath, 'utf8').trim(), secondHead, 'default bin/check on clean tree must stamp HEAD');
    assert.equal(runPrePush(dir, secondHead).status, 0, 'pre-push must accept stamped default select check');

    const explicitFullProc = spawnSync('bash', ['bin/check', '--full'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.notEqual(explicitFullProc.status, 0, 'explicit --full must still execute sentinel Tier 2 and fail');
    assert.match(explicitFullProc.stdout, /mode=full/);
    assert.equal(existsSync(sentinel), true, 'explicit --full must run Tier 2 sentinel');
    assert.equal(existsSync(stampPath), false, 'failed explicit --full must clear prior stamp');

    const repoPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(repoPkg.scripts?.test, 'node tests/runner/run-tests.js --full');

    // (d) --fast on stamped secondHead clears stamp, runs Tier 1 only, skips sentinel Tier 2, blocks pre-push
    rmSync(tier1Marker, { force: true });
    rmSync(sentinel, { force: true });
    writeFileSync(stampPath, `${secondHead}\n`, 'utf8');
    const fastProc = spawnSync('bash', ['bin/check', '--fast'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(fastProc.status, 0, fastProc.stderr + fastProc.stdout);
    assert.equal(existsSync(tier1Marker), true, '--fast must actually execute Tier 1 tests');
    assert.equal(existsSync(stampPath), false, '--fast must remove stale .git/check-passed');
    assert.equal(existsSync(sentinel), false, '--fast must not execute Tier 2 tests');
    const prePushFast = runPrePush(dir, secondHead);
    assert.notEqual(prePushFast.status, 0);
    assert.match(prePushFast.stderr, /Run \.\/bin\/check on a clean commit before pushing/);

    // (e) Failed automatic re-check on a clean, pre-stamped HEAD clears .git/check-passed and blocks pre-push
    writeFile(dir, 'tests/baseline.test.js', `import test from 'node:test'; test('fail', () => { throw new Error('boom'); });\n`);
    git(dir, ['add', 'tests/baseline.test.js']);
    git(dir, ['commit', '-m', 'failing baseline']);
    const failHead = git(dir, ['rev-parse', 'HEAD']).trim();
    writeFileSync(stampPath, `${failHead}\n`, 'utf8');
    const failProc = spawnSync('bash', ['bin/check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.notEqual(failProc.status, 0, 'failed automatic re-check must exit non-zero');
    assert.equal(existsSync(stampPath), false, 'failed automatic re-check must clear stale .git/check-passed');

    const prePushFail = runPrePush(dir, failHead);
    assert.notEqual(prePushFail.status, 0);
    assert.match(prePushFail.stderr, /Run \.\/bin\/check on a clean commit before pushing/);
  });
});

test('bin/check forbids stamping on any manual scope override while stamping automatic branch and 2-parent merge runs', { skip: !hasInternalBinScripts }, async () => {
  const runPrePush = (dir, sha) =>
    spawnSync('bash', ['.githooks/pre-push'], {
      cwd: dir,
      input: `refs/heads/main ${sha} refs/heads/main 0000000000000000000000000000000000000000\n`,
      encoding: 'utf8',
    });

  await withTempDir('gutendocs-unforgeable-stamp-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'LICENSE', 'Business Source License 1.1\n');
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'AGENTS.md', '# Agents\n');
    symlinkSync('AGENTS.md', path.join(dir, 'CLAUDE.md'));
    writeFile(dir, 'paseo.json', '{}\n');
    writeFile(dir, '.paseo/engineers.json', '{}\n');
    writeFile(dir, 'internal-docs/main-note.md', 'initial\n');
    writeFile(dir, 'src/wp-bridge/LICENSE', 'GNU GENERAL PUBLIC LICENSE\n');
    writeFile(dir, 'skills/gutendocs/SKILL.md', '---\nname: gutendocs\ndescription: Temporary test skill.\n---\n');
    writeFile(dir, 'src/cli/index.js', '#!/usr/bin/env node\n');
    chmodSync(path.join(dir, 'src/cli/index.js'), 0o755);
    const syntheticPkg = {
      name: '@presswow/gutendocs',
      version: '0.0.0',
      type: 'module',
      license: 'SEE LICENSE IN LICENSE',
      publishConfig: { access: 'public' },
      engines: { node: '>=24.18.0', npm: '>=11.16.0' },
      bin: { gutendocs: 'src/cli/index.js' },
      files: ['src/', 'skills/', 'LICENSE', 'README.md'],
      scripts: { test: 'node tests/runner/run-tests.js --full' },
    };
    writeFile(dir, 'package.json', JSON.stringify(syntheticPkg, null, 2));
    writeFile(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: syntheticPkg.name,
        version: syntheticPkg.version,
        lockfileVersion: 3,
        packages: { '': { name: syntheticPkg.name, version: syntheticPkg.version, engines: syntheticPkg.engines } },
      }, null, 2),
    );
    writeFile(dir, 'node_modules/.package-lock.json', '{}\n');
    const futureSec = Date.now() / 1000 + 60;
    utimesSync(path.join(dir, 'node_modules/.package-lock.json'), futureSec, futureSec);
    const tier1Marker = path.join(dir, 'tier1-ran');
    const tier2Marker = path.join(dir, 'tier2-ran');
    writeFile(dir, 'tests/baseline.test.js', `import assert from 'node:assert/strict'; import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('ok', () => { writeFileSync(${JSON.stringify(tier1Marker)}, 'ran'); assert.equal(1, 1); });\n`);
    writeFile(dir, 'tests/build/e2e.test.js', `import assert from 'node:assert/strict'; import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('ok-e2e', () => { writeFileSync(${JSON.stringify(tier2Marker)}, 'ran'); assert.equal(1, 1); });\n`);

    for (const rel of [
      'bin/check',
      'bin/sync-public',
      '.githooks/pre-push',
      'tests/runner/select-tests.js',
      'tests/runner/run-tests.js',
      'tests/runner/run-store.js',
      'tests/runner/check-cache.js',
      'tests/runner/case-reporter.mjs',
      'tests/runner/case-filter.mjs',
    ]) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
    }
    chmodSync(path.join(dir, 'bin/check'), 0o755);
    chmodSync(path.join(dir, 'bin/sync-public'), 0o755);
    chmodSync(path.join(dir, '.githooks/pre-push'), 0o755);

    writeFile(dir, '.gitignore', 'node_modules/\ntier1-ran\ntier2-ran\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    const baseSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', baseSha]);

    // Branch commit behind origin/main with AGENTS.md-only change
    git(dir, ['checkout', '-b', 'feat']);
    writeFile(dir, 'AGENTS.md', '# Agents v2\n');
    git(dir, ['add', 'AGENTS.md']);
    git(dir, ['commit', '-m', 'update agents']);
    const featSha = git(dir, ['rev-parse', 'HEAD']).trim();
    const stampPath = path.join(dir, '.git', 'check-passed');

    const manualCases = [
      ['--select', '--files', 'AGENTS.md'],
      ['--select', '--files=AGENTS.md'],
      ['--select', '--base', 'HEAD'],
      ['--select', '--base', 'HEAD~1'],
      ['--select', '--extra-base', 'HEAD~1'],
      ['--select', '--base', 'HEAD~1..HEAD', '--extra-base', 'HEAD~1..HEAD~1'],
      ['--select', '--fail-fast'],
      ['--full', '--files', 'AGENTS.md'],
    ];

    for (const args of manualCases) {
      rmSync(tier1Marker, { force: true });
      rmSync(tier2Marker, { force: true });
      writeFileSync(stampPath, `${featSha}\n`, 'utf8');
      const proc = spawnSync('bash', ['bin/check', ...args], { cwd: dir, encoding: 'utf8' });
      assert.equal(proc.status, 0, `${args.join(' ')} failed: ${proc.stderr}${proc.stdout}`);
      assert.match(proc.stdout, /not stamped; manual scope override cannot authorize git push/, args.join(' '));
      assert.equal(existsSync(stampPath), false, `${args.join(' ')} must clear prior stamp and write no stamp`);
      const prePush = runPrePush(dir, featSha);
      assert.notEqual(prePush.status, 0, `pre-push must reject after ${args.join(' ')}`);
    }

    // --explain with manual flags remains strictly read-only and preserves a valid stamp
    for (const explainArgs of [
      ['--explain', '--files', 'AGENTS.md'],
      ['--explain', '--base', 'HEAD~1'],
    ]) {
      writeFileSync(stampPath, `${featSha}\n`, 'utf8');
      const proc = spawnSync('bash', ['bin/check', ...explainArgs], { cwd: dir, encoding: 'utf8' });
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
      assert.equal(readFileSync(stampPath, 'utf8').trim(), featSha, `${explainArgs.join(' ')} must preserve valid stamp`);
      assert.equal(runPrePush(dir, featSha).status, 0);
    }

    // Automatic ./bin/check (no manual scope overrides) skips Tier 2 for AGENTS.md-only branch diff, stamps HEAD, pre-push accepts
    rmSync(tier1Marker, { force: true });
    rmSync(tier2Marker, { force: true });
    rmSync(stampPath, { force: true });
    const autoBranchProc = spawnSync('bash', ['bin/check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(autoBranchProc.status, 0, autoBranchProc.stderr + autoBranchProc.stdout);
    assert.match(autoBranchProc.stdout, /mode=select/);
    assert.equal(existsSync(tier1Marker), true);
    assert.equal(existsSync(tier2Marker), false);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), featSha);
    assert.equal(runPrePush(dir, featSha).status, 0);

    // 1-sided internal-note merge on main where HEAD^1 == origin/main
    git(dir, ['checkout', 'main']);
    writeFile(dir, 'internal-docs/main-note.md', 'note v2\n');
    git(dir, ['add', 'internal-docs/main-note.md']);
    git(dir, ['commit', '-m', 'main internal note']);
    const mainOneSidedSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainOneSidedSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'feat']);
    const mergeOneSidedSha = git(dir, ['rev-parse', 'HEAD']).trim();

    rmSync(tier1Marker, { force: true });
    rmSync(tier2Marker, { force: true });
    rmSync(stampPath, { force: true });
    const mergeOneSidedProc = spawnSync('bash', ['bin/check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(mergeOneSidedProc.status, 0, mergeOneSidedProc.stderr + mergeOneSidedProc.stdout);
    assert.match(mergeOneSidedProc.stdout, /mode=select/);
    assert.equal(existsSync(tier1Marker), true);
    assert.equal(existsSync(tier2Marker), false, '1-sided internal-note merge must skip unrelated Tier 2');
    assert.equal(readFileSync(stampPath, 'utf8').trim(), mergeOneSidedSha);
    assert.equal(runPrePush(dir, mergeOneSidedSha).status, 0);

    // 2-sided non-internal merge on main where HEAD^1 == origin/main escalates to FULL and stamps merged HEAD
    git(dir, ['update-ref', 'refs/remotes/origin/main', mergeOneSidedSha]);
    git(dir, ['checkout', '-b', 'feat-two']);
    writeFile(dir, 'AGENTS.md', '# Agents v3\n');
    git(dir, ['add', 'AGENTS.md']);
    git(dir, ['commit', '-m', 'agents v3']);

    git(dir, ['checkout', 'main']);
    writeFile(dir, 'README.md', '# Updated README\n');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'readme update']);
    const mainTwoSidedSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainTwoSidedSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'feat-two']);
    const mergeTwoSidedSha = git(dir, ['rev-parse', 'HEAD']).trim();

    rmSync(tier1Marker, { force: true });
    rmSync(tier2Marker, { force: true });
    rmSync(stampPath, { force: true });
    const mergeTwoSidedProc = spawnSync('bash', ['bin/check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(mergeTwoSidedProc.status, 0, mergeTwoSidedProc.stderr + mergeTwoSidedProc.stdout);
    assert.match(mergeTwoSidedProc.stdout, /mode=full/);
    assert.match(mergeTwoSidedProc.stdout, /Both merge sides modified non-internal paths/);
    assert.equal(existsSync(tier1Marker), true);
    assert.equal(existsSync(tier2Marker), true, '2-sided non-internal merge must run Tier 2');
    assert.equal(readFileSync(stampPath, 'utf8').trim(), mergeTwoSidedSha);
    assert.equal(runPrePush(dir, mergeTwoSidedSha).status, 0);
  });
});

test('GD-43 reader, theme, site, editor, block-metadata, and client-runtime selection rules stay isolated and conservative', async () => {
  const realTests = discoverTests(REPO_ROOT);
  const realGraph = buildImportGraph(REPO_ROOT);
  const sel = (files, allTests = realTests, importGraph = realGraph) =>
    selectTests({ repoRoot: REPO_ROOT, mode: 'select', changedFiles: files, allTests, importGraph });

  // 1. GD-39 5-file replay (branch path)
  const gd39Files = [
    'src/blocks/code/view.js',
    'src/theme/style.css',
    'src/theme/theme.json',
    'tests/blocks/views.test.js',
    'tests/theme/theme.test.js',
  ];
  const gd39 = sel(gd39Files);
  assert.equal(gd39.mode, 'select');
  for (const required of [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/theme/theme-live.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(gd39.tier2.includes(required), `GD-39 replay missing Tier 2 ${required}`);
  }
  for (const excluded of [
    'tests/playground/editor-browser.test.js',
    'tests/playground/gd29-refresh-browser.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/gd14-live-e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/build/e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
  ]) {
    assert.ok(!gd39.tier2.includes(excluded), `GD-39 replay must omit ${excluded}`);
  }
  for (const required of [
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/blocks/views.test.js',
    'tests/blocks/registry.test.js',
    'tests/theme/theme.test.js',
    'tests/build/unit.test.js',
    'tests/build/redirects.test.js',
    'tests/installer/website-ui.test.js',
    'tests/public-docs/sites.test.js',
  ]) {
    assert.ok(gd39.tier1.includes(required), `GD-39 replay missing Tier 1 ${required}`);
  }

  // 2. GD-39 5-file replay on simulated 1-sided merge path (git diff merge commit)
  await withTempDir('gutendocs-gd39-merge-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'internal-docs/log.md', 'v1\n');
    for (const f of gd39Files) writeFile(dir, f, '// v1\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);

    git(dir, ['checkout', '-b', 'gd39']);
    for (const f of gd39Files) writeFile(dir, f, '// v2\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'gd39 fix']);

    git(dir, ['checkout', 'main']);
    writeFile(dir, 'internal-docs/log.md', 'v2\n');
    git(dir, ['add', 'internal-docs/log.md']);
    git(dir, ['commit', '-m', 'main internal note']);
    const mainSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', mainSha]);
    git(dir, ['merge', '--no-ff', '--no-edit', 'gd39']);

    const mergedSel = resolveSelection({
      repoRoot: dir,
      mode: 'select',
      allTests: realTests,
      importGraph: realGraph,
    });
    assert.equal(mergedSel.mode, 'select');
    assert.equal(mergedSel.escalated, false);
    for (const required of [
      'tests/public-docs/docs-build.e2e.test.js',
      'tests/theme/theme-live.e2e.test.js',
      'tests/blocks/code-copy-browser.test.js',
    ]) {
      assert.ok(mergedSel.tier2.includes(required), `merged GD-39 missing Tier 2 ${required}`);
    }
    assert.ok(!mergedSel.tier2.includes('tests/playground/editor-browser.test.js'));
    assert.ok(!mergedSel.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));
  });

  // 3. Site isolation (marketing site stays isolated from docs, editor, and decoupled code-copy-browser)
  for (const mktPath of [
    'public-docs/marketing/themes/landing/style.css',
    'public-docs/marketing/docs/pages/index.md',
    'public-docs/marketing/docs/pages/licensing.md',
  ]) {
    const r = sel([mktPath]);
    assert.ok(r.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'), mktPath);
    assert.ok(!r.tier2.includes('tests/public-docs/docs-build.e2e.test.js'), mktPath);
    assert.ok(!r.tier2.includes('tests/playground/editor-browser.test.js'), mktPath);
    assert.ok(!r.tier2.includes('tests/blocks/code-copy-browser.test.js'), mktPath);
  }
  const docsPage = sel(['public-docs/docs/docs/pages/getting-started/index.md']);
  assert.ok(docsPage.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(!docsPage.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));
  assert.ok(!docsPage.tier2.includes('tests/playground/editor-browser.test.js'));

  // 4. Reader-only block view scripts
  const codeView = sel(['src/blocks/code/view.js']);
  assert.ok(codeView.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(codeView.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!codeView.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(codeView.tier1.includes('tests/blocks/views.test.js'));
  assert.ok(codeView.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(codeView.tier1.includes('tests/build/unit.test.js'));
  assert.ok(codeView.tier1.includes('tests/public-docs/sites.test.js'));
  assert.ok(!codeView.tier1.includes('tests/wp-bridge/bridge.test.js'));

  const tabsView = sel(['src/blocks/tabs/view.js']);
  assert.ok(tabsView.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(!tabsView.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!tabsView.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(tabsView.tier1.includes('tests/blocks/views.test.js'));
  assert.ok(tabsView.tier1.includes('tests/blocks/registry.test.js'));

  // 5. Block styles
  const codeStyle = sel(['src/blocks/code/style.css']);
  assert.ok(codeStyle.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(codeStyle.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!codeStyle.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(codeStyle.tier1.includes('tests/theme/theme.test.js'));
  assert.ok(codeStyle.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(codeStyle.tier1.includes('tests/public-docs/sites.test.js'));

  const calloutStyle = sel(['src/blocks/callout/style.css']);
  assert.ok(calloutStyle.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(!calloutStyle.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!calloutStyle.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(calloutStyle.tier1.includes('tests/theme/theme.test.js'));
  assert.ok(calloutStyle.tier1.includes('tests/public-docs/sites.test.js'));

  // 6. Theme presentation vs theme.json vs unknown bundled theme file
  for (const themePath of [
    'src/theme/style.css',
    'src/theme/theme.json',
    'src/theme/templates/page.html',
    'src/theme/parts/header.html',
  ]) {
    const r = sel([themePath]);
    assert.equal(r.mode, 'select', themePath);
    for (const required of [
      'tests/public-docs/docs-build.e2e.test.js',
      'tests/theme/theme-live.e2e.test.js',
      'tests/blocks/code-copy-browser.test.js',
    ]) {
      assert.ok(r.tier2.includes(required), `${themePath} missing ${required}`);
    }
    assert.ok(r.tier1.includes('tests/theme/theme.test.js'), themePath);
    assert.ok(!r.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'), themePath);
    assert.ok(!r.tier2.includes('tests/playground/editor-browser.test.js'), themePath);
    assert.ok(!r.tier2.includes('tests/build/e2e.test.js'), themePath);
  }
  for (const unknownThemePath of ['src/theme/extra.php', 'src/theme/assets/logo.svg']) {
    const r = sel([unknownThemePath]);
    assert.equal(r.mode, 'full', unknownThemePath);
    assert.equal(r.escalated, true, unknownThemePath);
  }

  // 7. Editor-only & mixed edits
  const codeEditor = sel(['src/blocks/code/editor.js']);
  assert.ok(codeEditor.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(!codeEditor.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!codeEditor.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  assert.ok(codeEditor.tier1.includes('tests/blocks/content.test.js'));
  assert.ok(codeEditor.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(codeEditor.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.ok(!codeEditor.tier1.includes('tests/blocks/views.test.js'));

  const mixedViewEditor = sel(['src/blocks/code/view.js', 'src/blocks/code/editor.js']);
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(mixedViewEditor.tier2.includes(required), `mixed edit missing Tier 2 ${required}`);
  }
  assert.ok(!mixedViewEditor.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));
  for (const required of [
    'tests/blocks/views.test.js',
    'tests/blocks/content.test.js',
    'tests/wp-bridge/bridge.test.js',
    'tests/public-docs/sites.test.js',
  ]) {
    assert.ok(mixedViewEditor.tier1.includes(required), `mixed edit missing ${required}`);
  }

  const mixedMarketingEditor = sel([
    'public-docs/marketing/docs/pages/index.md',
    'src/blocks/code/editor.js',
  ]);
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
  ]) {
    assert.ok(mixedMarketingEditor.tier2.includes(required), `mixed marketing+editor edit missing Tier 2 ${required}`);
  }
  assert.ok(!mixedMarketingEditor.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(!mixedMarketingEditor.tier2.includes('tests/public-docs/docs-build.e2e.test.js'));
  for (const required of [
    'tests/blocks/content.test.js',
    'tests/wp-bridge/bridge.test.js',
    'tests/public-docs/sites.test.js',
  ]) {
    assert.ok(mixedMarketingEditor.tier1.includes(required), `mixed marketing+editor edit missing ${required}`);
  }

  // 8. Block metadata, GD-35 schema, render.js, index.js, roundtrip, and unknown block paths
  const codeMeta = sel(['src/blocks/code/block.json']);
  assert.equal(codeMeta.mode, 'select');
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(codeMeta.tier2.includes(required), `codeMeta missing ${required}`);
  }
  for (const excluded of [
    'tests/playground/wp-baseline.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
  ]) {
    assert.ok(!codeMeta.tier2.includes(excluded), `codeMeta must omit ${excluded}`);
  }

  const calloutMeta = sel(['src/blocks/callout/gutendocs.json']);
  assert.equal(calloutMeta.mode, 'select');
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]) {
    assert.ok(calloutMeta.tier2.includes(required), `calloutMeta missing ${required}`);
  }
  for (const excluded of [
    'tests/blocks/code-copy-browser.test.js',
    'tests/playground/wp-baseline.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
  ]) {
    assert.ok(!calloutMeta.tier2.includes(excluded), `calloutMeta must omit ${excluded}`);
  }

  const tabsMeta = sel(['src/blocks/tabs/block.json']);
  assert.equal(tabsMeta.mode, 'select');
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]) {
    assert.ok(tabsMeta.tier2.includes(required), `tabsMeta missing ${required}`);
  }
  assert.ok(!tabsMeta.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));
  assert.ok(!tabsMeta.tier2.includes('tests/blocks/code-copy-browser.test.js'));

  const schemaSel = sel(['src/blocks/block.schema.json']);
  assert.equal(schemaSel.mode, 'select');
  assert.deepEqual(schemaSel.tier2, []);
  assert.ok(schemaSel.tier1.includes('tests/blocks/schema.test.js'));
  assert.ok(schemaSel.tier1.includes('tests/blocks/staging.test.js'));
  assert.ok(schemaSel.tier1.includes('tests/blocks/registry.test.js'));
  assert.ok(schemaSel.tier1.includes('tests/skill/skill.test.js'));
  assert.ok(schemaSel.tier1.includes('tests/public-docs/sites.test.js'));

  const renderSel = sel(['src/blocks/render.js']);
  assert.equal(renderSel.mode, 'select');
  for (const required of [
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(renderSel.tier2.includes(required), `renderSel missing ${required}`);
  }
  for (const excluded of [
    'tests/playground/editor-browser.test.js',
    'tests/playground/wp-baseline.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
  ]) {
    assert.ok(!renderSel.tier2.includes(excluded), `renderSel must omit ${excluded}`);
  }

  const indexSel = sel(['src/blocks/index.js']);
  assert.equal(indexSel.mode, 'select');
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/build/e2e.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(indexSel.tier2.includes(required), `src/blocks/index.js missing ${required}`);
  }

  const roundtripSel = sel(['src/content/roundtrip.js']);
  assert.equal(roundtripSel.mode, 'select');
  assert.ok(roundtripSel.tier2.includes('tests/playground/gd29-refresh-browser.test.js'));
  assert.ok(roundtripSel.tier2.includes('tests/playground/editor-browser.test.js'));
  assert.ok(roundtripSel.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(roundtripSel.tier2.includes('tests/build/blocks-theme.e2e.test.js'));

  for (const unknownBlockPath of [
    'src/blocks/unknown.js',
    'src/blocks/code/sub/extra.js',
    'src/blocks/accordion/view.js',
    'src/blocks/accordion/style.css',
    'src/blocks/accordion/block.json',
  ]) {
    const r = sel([unknownBlockPath]);
    assert.equal(r.mode, 'full', unknownBlockPath);
    assert.equal(r.escalated, true, unknownBlockPath);
  }

  // 9. Static client runtime (src/build/client.js)
  const clientSel = sel(['src/build/client.js']);
  assert.equal(clientSel.mode, 'select');
  assert.ok(clientSel.tier1.includes('tests/build/unit.test.js'));
  assert.ok(clientSel.tier1.includes('tests/theme/theme.test.js'));
  for (const required of [
    'tests/build/e2e.test.js',
    'tests/theme/theme-compat.e2e.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(clientSel.tier2.includes(required), `clientSel missing ${required}`);
  }
  for (const excluded of [
    'tests/playground/wp-baseline.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
  ]) {
    assert.ok(!clientSel.tier2.includes(excluded), `clientSel must omit ${excluded}`);
  }

  // 10. Changed tests run themselves; renames and deletions union safely; unknown rename escalates
  for (const selfTest of ['tests/blocks/code-copy-browser.test.js', 'tests/build/blocks-theme.e2e.test.js']) {
    const r = sel([selfTest]);
    assert.equal(r.mode, 'select');
    assert.ok(r.selected.includes(selfTest));
  }
  const renameParsed = parseGitNameStatusZ(
    ['R100', 'src/blocks/code/view.js', 'src/blocks/code/editor.js', 'D', 'src/theme/style.css', ''].join('\0'),
  );
  const renameSel = sel(renameParsed);
  assert.equal(renameSel.mode, 'select');
  for (const required of [
    'tests/playground/editor-browser.test.js',
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/theme/theme-live.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]) {
    assert.ok(renameSel.tier2.includes(required), `renameSel missing ${required}`);
  }
  const badRenameParsed = parseGitNameStatusZ(
    ['R100', 'src/blocks/code/view.js', 'src/blocks/code/unexpected.js', ''].join('\0'),
  );
  assert.equal(sel(badRenameParsed).mode, 'full');

  // 11. Reconciled GD-35 coverage and sibling forward compatibility (GD-34, GD-42) via addResolved
  const withSiblings = [
    ...new Set([
      ...realTests,
      'tests/theme/theme-compat.e2e.test.js',
      'tests/installer/website-ui.test.js',
    ]),
  ];
  assert.ok(
    sel(['src/build/client.js'], withSiblings, realGraph).tier2.includes(
      'tests/theme/theme-compat.e2e.test.js',
    ),
  );
  for (const p of ['src/blocks/index.js', 'src/blocks/render.js', 'src/blocks/code/block.json']) {
    assert.ok(
      sel([p], realTests, realGraph).tier2.includes(
        'tests/blocks/custom-block-browser.e2e.test.js',
      ),
      `${p} must select custom-block-browser.e2e.test.js`,
    );
  }
  for (const p of ['src/blocks/code/view.js', 'src/blocks/code/style.css', 'src/blocks/tabs/view.js', 'src/blocks/callout/style.css', 'src/blocks/code/editor.js']) {
    assert.ok(
      !sel([p], realTests, realGraph).tier2.includes(
        'tests/blocks/custom-block-browser.e2e.test.js',
      ),
      `${p} must omit custom-block-browser.e2e.test.js`,
    );
  }
  assert.ok(!gd39.tier2.includes('tests/blocks/custom-block-browser.e2e.test.js'));
  const codeViewGd42 = sel(['src/blocks/code/view.js'], withSiblings, realGraph);
  assert.ok(codeViewGd42.tier1.includes('tests/installer/website-ui.test.js'));
  assert.ok(codeViewGd42.tier2.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(
    sel(['src/blocks/render.js'], withSiblings, realGraph).tier1.includes(
      'tests/installer/website-ui.test.js',
    ),
  );
});

test('selectTests classifies tests/installer as Tier 1 and routes GD-42 installer paths accurately', () => {
  const installerTests = [
    'tests/installer/delivery.test.js',
    'tests/installer/install-ps1.test.js',
    'tests/installer/install-sh.test.js',
    'tests/installer/website-ui.test.js',
  ];
  const withInstaller = [
    ...POST_SPLIT_TESTS,
    'tests/blocks/code-copy-browser.test.js',
    'tests/cli/distribution.test.js',
    ...installerTests,
  ];
  const classified = classifyTests(withInstaller);
  for (const t of installerTests) {
    assert.ok(classified.tier1.includes(t), `${t} must classify as Tier 1`);
    assert.equal(classified.tier2.includes(t), false, `${t} must not classify as Tier 2`);
  }

  const g = emptyGraph();
  const sel = (files, allTests = withInstaller) =>
    selectTests({ mode: 'select', changedFiles: files, allTests, importGraph: g });

  // Changed installer test runs itself + baseline + hygiene only (0 Tier 2)
  for (const t of installerTests) {
    const r = sel([t]);
    assert.equal(r.mode, 'select', t);
    assert.deepEqual(r.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js', t], t);
    assert.deepEqual(r.tier2, [], t);
  }

  // public-docs/marketing/static/ selects full installer Tier 1 set + distribution + sites + marketing E2E
  for (const p of [
    'public-docs/marketing/static/install.sh',
    'public-docs/marketing/static/install.ps1',
    'public-docs/marketing/static/.gitattributes',
  ]) {
    const r = sel([p]);
    assert.equal(r.mode, 'select', p);
    assert.deepEqual(
      r.tier1,
      [
        'tests/baseline.test.js',
        'tests/cli/distribution.test.js',
        'tests/hygiene.test.js',
        'tests/installer/delivery.test.js',
        'tests/installer/install-ps1.test.js',
        'tests/installer/install-sh.test.js',
        'tests/installer/website-ui.test.js',
        'tests/public-docs/sites.test.js',
      ],
      p,
    );
    assert.deepEqual(r.tier2, ['tests/public-docs/marketing-build.e2e.test.js'], p);
  }

  // Pre-Wave-2 (when tests/installer/*.test.js do not exist yet) skips missing files cleanly without FULL fallback
  const preWave2 = sel(['public-docs/marketing/static/install.sh'], POST_SPLIT_TESTS);
  assert.equal(preWave2.mode, 'select');
  assert.equal(preWave2.fallback, false);
  assert.deepEqual(preWave2.tier1, [
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/public-docs/sites.test.js',
  ]);
  assert.deepEqual(preWave2.tier2, ['tests/public-docs/marketing-build.e2e.test.js']);

  // Marketing blocks and pages include website-ui.test.js and delivery.test.js plus existing tests
  // (code-copy-browser.test.js is decoupled from marketing and excluded)
  for (const p of [
    'public-docs/marketing/blocks/install-option/view.js',
    'public-docs/marketing/docs/pages/index.md',
  ]) {
    const r = sel([p]);
    assert.equal(r.mode, 'select', p);
    assert.ok(r.tier1.includes('tests/public-docs/sites.test.js'), p);
    assert.ok(r.tier1.includes('tests/cli/check.test.js'), p);
    assert.ok(r.tier1.includes('tests/installer/website-ui.test.js'), p);
    assert.ok(r.tier1.includes('tests/installer/delivery.test.js'), p);
    assert.deepEqual(r.tier2, ['tests/public-docs/marketing-build.e2e.test.js'], p);
  }

  // Cross-surface docs, README, and skill include website-ui.test.js; LICENSE does not
  const docsSel = sel(['public-docs/docs/docs/pages/getting-started/index.md']);
  assert.ok(docsSel.tier1.includes('tests/installer/website-ui.test.js'));
  assert.ok(docsSel.tier1.includes('tests/public-docs/sites.test.js'));
  assert.ok(docsSel.tier1.includes('tests/skill/skill.test.js'));

  const readmeSel = sel(['README.md']);
  assert.ok(readmeSel.tier1.includes('tests/installer/website-ui.test.js'));
  assert.ok(readmeSel.tier1.includes('tests/public-docs/sites.test.js'));

  const licenseSel = sel(['LICENSE']);
  assert.equal(licenseSel.tier1.includes('tests/installer/website-ui.test.js'), false);

  const skillSel = sel(['skills/gutendocs/SKILL.md']);
  assert.ok(skillSel.tier1.includes('tests/installer/website-ui.test.js'));
  assert.ok(skillSel.tier1.includes('tests/skill/skill.test.js'));

  // bin/deploy, src/deploy/static-delivery.js, and src/build/static-files.js include delivery.test.js
  const deployBinSel = sel(['bin/deploy']);
  assert.ok(deployBinSel.tier1.includes('tests/installer/delivery.test.js'));
  assert.ok(deployBinSel.tier1.includes('tests/public-docs/sites.test.js'));
  assert.deepEqual(deployBinSel.tier2, [
    'tests/public-docs/docs-build.e2e.test.js',
    'tests/public-docs/marketing-build.e2e.test.js',
  ]);

  const deployModSel = sel(['src/deploy/static-delivery.js']);
  assert.ok(deployModSel.tier1.includes('tests/installer/delivery.test.js'));
  assert.ok(deployModSel.tier1.includes('tests/deploy/orchestrator.test.js'));
  assert.deepEqual(deployModSel.tier2, []);

  const buildModSel = sel(['src/build/static-files.js']);
  assert.ok(buildModSel.tier1.includes('tests/installer/delivery.test.js'));
  assert.ok(buildModSel.tier1.includes('tests/build/unit.test.js'));
  assert.ok(buildModSel.tier2.includes('tests/public-docs/marketing-build.e2e.test.js'));

  // All .github/* files fall back conservatively to FULL
  for (const ghPath of [
    '.github/workflows/verify-windows-install.yml',
    '.github/workflows/other.yml',
    '.github/CODEOWNERS',
  ]) {
    const r = sel([ghPath]);
    assert.equal(r.mode, 'full', ghPath);
  }

  // Conservative FULL fallback preserved for infra files and unmapped bin/mac
  for (const infra of [
    'bin/check',
    'bin/sync-public',
    'package.json',
    'package-lock.json',
    'tests/runner/select-tests.js',
    'bin/mac',
  ]) {
    const r = sel([infra]);
    assert.equal(r.mode, 'full', infra);
  }
});
