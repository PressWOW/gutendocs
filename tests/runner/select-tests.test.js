import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  cloneFixtureRepo,
  hasInternalBinScripts,
  offlineGitEnv,
  REPO_ROOT,
  runPool,
  withTempDirAsync,
  writeFile,
} from './fixture-helpers.js';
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
  TIER1_LPT_ORDER,
  TIER2_LPT_ORDER,
  TIER3_LPT_ORDER,
} from './select-tests.js';

const POST_SPLIT_TESTS = [
  'tests/baseline.test.js',
  'tests/blocks/code-copy-browser.test.js',
  'tests/blocks/content.test.js',
  'tests/blocks/custom-block-browser.e2e.test.js',
  'tests/blocks/editor-blocks-browser.test.js',
  'tests/blocks/local-e2e.test.js',
  'tests/blocks/registry.test.js',
  'tests/blocks/staging.test.js',
  'tests/blocks/views.test.js',
  'tests/build/blocks-theme.e2e.test.js',
  'tests/build/e2e.test.js',
  'tests/build/gd14-metadata-discovery.e2e.test.js',
  'tests/build/gd14-metadata-discovery.test.js',
  'tests/build/hierarchy-order.e2e.test.js',
  'tests/build/patterns-navigation.e2e.test.js',
  'tests/build/redirects.test.js',
  'tests/build/unit.test.js',
  'tests/cli/check.test.js',
  'tests/cli/cli.test.js',
  'tests/cli/distribution.test.js',
  'tests/cli/e2e-check-preview.test.js',
  'tests/cli/help.test.js',
  'tests/cli/preview.test.js',
  'tests/cli/progress-wiring.test.js',
  'tests/cli/progress.test.js',
  'tests/cli/scaffold-browser.e2e.test.js',
  'tests/cli/scaffold.e2e.test.js',
  'tests/cli/scaffold.test.js',
  'tests/cli/serve-browser.e2e.test.js',
  'tests/cli/serve.test.js',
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
  'tests/hygiene.test.js',
  'tests/installer/delivery.test.js',
  'tests/installer/install-ps1.test.js',
  'tests/installer/install-sh.test.js',
  'tests/playground/core-blocks-browser.test.js',
  'tests/playground/editor-browser.test.js',
  'tests/playground/gd14-live-e2e.test.js',
  'tests/playground/gd29-admin-network-browser.test.js',
  'tests/playground/gd29-dirty-guards-browser.test.js',
  'tests/playground/gd29-refresh-handoff-browser.test.js',
  'tests/playground/ids-plugins-ipc.test.js',
  'tests/playground/live-integration.test.js',
  'tests/playground/live-refresh-unit.test.js',
  'tests/playground/media-library-browser.test.js',
  'tests/playground/page-ordering-browser.test.js',
  'tests/playground/page-ordering-live.e2e.test.js',
  'tests/playground/page-ordering-unit.test.js',
  'tests/playground/patterns-navigation-browser.test.js',
  'tests/playground/plugin-compat.e2e.test.js',
  'tests/playground/site-editor-browser.test.js',
  'tests/runner/check-cache.test.js',
  'tests/runner/continue-retry.test.js',
  'tests/runner/file-cache.test.js',
  'tests/runner/select-tests.test.js',
  'tests/skill/skill-build.e2e.test.js',
  'tests/skill/skill.test.js',
  'tests/theme/theme-browser.test.js',
  'tests/theme/theme-compat-block.e2e.test.js',
  'tests/theme/theme-compat-classic.e2e.test.js',
  'tests/theme/theme-live.e2e.test.js',
  'tests/theme/theme.test.js',
  'tests/wp-bridge/bridge.test.js',
  'tests/wp-bridge/document-metadata.test.js',
  'tests/wp-bridge/editor-sync.test.js',
  'tests/wp-bridge/page-ordering.test.js',
];

const PRE_SPLIT_TESTS = POST_SPLIT_TESTS.filter(
  (t) =>
    t !== 'tests/hygiene.test.js' &&
    t !== 'tests/blocks/code-copy-browser.test.js' &&
    t !== 'tests/theme/theme-browser.test.js' &&
    t !== 'tests/blocks/editor-blocks-browser.test.js' &&
    t !== 'tests/playground/core-blocks-browser.test.js' &&
    t !== 'tests/playground/media-library-browser.test.js' &&
    t !== 'tests/playground/patterns-navigation-browser.test.js' &&
    t !== 'tests/playground/site-editor-browser.test.js' &&
    t !== 'tests/cli/help.test.js' &&
    t !== 'tests/cli/progress.test.js' &&
    t !== 'tests/cli/progress-wiring.test.js' &&
    !t.includes('gd29-') &&
    !t.endsWith('.e2e.test.js'),
);

function emptyGraph() {
  return { imports: new Map(), importers: new Map(), fixtureUsers: new Map() };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: offlineGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

test('classifyTests handles 3-tier post-split LPT ordering, EXTRA_TIER3_RE, zero monoliths, and pre-split legacy files', () => {
  const post = classifyTests(POST_SPLIT_TESTS);
  assert.equal(post.all.length, 75);
  assert.equal(post.tier1.length, 44);
  assert.equal(post.tier2.length, 16);
  assert.equal(post.tier3.length, 15);
  assert.deepEqual(post.tier1.slice(0, TIER1_LPT_ORDER.length), [...TIER1_LPT_ORDER]);
  assert.deepEqual(post.tier2, [...TIER2_LPT_ORDER]);
  assert.deepEqual(post.tier3, [...TIER3_LPT_ORDER]);
  assert.equal(post.tier1Set.size + post.tier2Set.size + post.tier3Set.size, post.allSet.size);

  // Zero deleted monolith filenames remain in POST_SPLIT_TESTS or discovered repo tests
  const monolithBasenames = [
    'theme-compat' + '.e2e.test.js',
    'wp-baseline' + '.e2e.test.js',
    'writer-preview-parity' + '.e2e.test.js',
    'writer-preview' + '-browser.test.js',
    'gd29-refresh' + '-browser.test.js',
  ];
  const realRepoTests = discoverTests(REPO_ROOT);
  for (const name of monolithBasenames) {
    assert.equal(post.all.some((f) => f.endsWith(`/${name}`)), false, `deleted monolith ${name} must not exist in POST_SPLIT_TESTS`);
    assert.equal(realRepoTests.some((f) => f.endsWith(`/${name}`)), false, `deleted monolith ${name} must not exist in repo`);
  }

  // EXTRA_TIER3_RE matches *-browser.test.js and *-browser.e2e.test.js
  const withExtraBrowser = classifyTests([
    ...POST_SPLIT_TESTS,
    'tests/extra/sample-browser.test.js',
    'tests/extra/sample-browser.e2e.test.js',
    'tests/extra/sample-unit.test.js',
  ]);
  assert.equal(withExtraBrowser.tier3Set.has('tests/extra/sample-browser.test.js'), true);
  assert.equal(withExtraBrowser.tier3Set.has('tests/extra/sample-browser.e2e.test.js'), true);
  assert.equal(withExtraBrowser.tier2Set.has('tests/extra/sample-browser.e2e.test.js'), false);
  assert.equal(withExtraBrowser.tier1Set.has('tests/extra/sample-unit.test.js'), true);

  // Pre-split legacy classification still groups legacy monolith files safely
  const pre = classifyTests(PRE_SPLIT_TESTS);
  assert.ok(pre.tier2.includes('tests/build/gd14-metadata-discovery.test.js'));
  assert.ok(pre.tier2.includes('tests/skill/skill.test.js'));
  assert.ok(pre.tier2.includes('tests/theme/theme.test.js'));
  assert.ok(pre.tier3.includes('tests/playground/editor-browser.test.js'));
  assert.equal(pre.tier2[pre.tier2.length - 1], 'tests/theme/theme.test.js');
});

test('selectTests supports all 6 modes (fast, tier1, tier2, tier3, select, full)', () => {
  const g = emptyGraph();
  const fast = selectTests({ mode: 'fast', allTests: POST_SPLIT_TESTS, importGraph: g });
  const tier1 = selectTests({ mode: 'tier1', allTests: POST_SPLIT_TESTS, importGraph: g });
  const tier2 = selectTests({ mode: 'tier2', allTests: POST_SPLIT_TESTS, importGraph: g });
  const tier3 = selectTests({ mode: 'tier3', allTests: POST_SPLIT_TESTS, importGraph: g });
  const full = selectTests({ mode: 'full', allTests: POST_SPLIT_TESTS, importGraph: g });
  const sel = selectTests({ mode: 'select', changedFiles: ['AGENTS.md'], allTests: POST_SPLIT_TESTS, importGraph: g });

  assert.equal(fast.tier1.length, 44);
  assert.deepEqual(fast.tier2, []);
  assert.deepEqual(fast.tier3, []);
  assert.deepEqual(tier1.selected, fast.selected);
  assert.equal(tier1.mode, 'tier1');
  assert.deepEqual(tier2.tier1, []);
  assert.equal(tier2.tier2.length, 16);
  assert.deepEqual(tier2.tier3, []);
  assert.deepEqual(tier3.tier1, []);
  assert.deepEqual(tier3.tier2, []);
  assert.equal(tier3.tier3.length, 15);
  assert.equal(full.selected.length, 75);
  assert.equal(sel.mode, 'select');
  assert.deepEqual(sel.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js']);
  assert.deepEqual(sel.tier2, []);
  assert.deepEqual(sel.tier3, []);
  assert.ok(sel.omittedTier2Groups.length > 0);
  assert.ok(sel.omittedTier3Groups.length > 0);
});

test('selectTests manifest rules isolate internal, public, CLI, deploy, theme, blocks, build, tightened sub-rules, playground, and content changes', () => {
  const g = emptyGraph();
  const sel = (files, allTests = POST_SPLIT_TESTS, importGraph = g) =>
    selectTests({ mode: 'select', changedFiles: files, allTests, importGraph });

  // Internal-only: baseline + hygiene only (includes design/, repo/editor/agent metadata, non-runtime root docs)
  for (const p of [
    'internal-docs/feature-requests/note.md',
    'design/homepage/mockup.html',
    'docs/architecture.md',
    'documentation/notes.txt',
    '.paseo-factory/config.json',
    '.paseo-factory/workers/test-architect/memory.md',
    '.agents/skills/demo/SKILL.md',
    '.claude/settings.json',
    '.cursor/rules/style.mdc',
    '.codex/config.toml',
    '.vscode/settings.json',
    '.idea/workspace.xml',
    '.github/workflows/verify-windows-install.yml',
    '.github/CODEOWNERS',
    '.gitignore',
    '.gitattributes',
    '.gitmodules',
    '.mailmap',
    '.editorconfig',
    '.main-only',
    '.distignore',
    '.dockerignore',
    '.prettierignore',
    'nested/.eslintignore',
    '.DS_Store',
    'src/.DS_Store',
    'skills-lock.json',
    'CODEOWNERS',
    'renovate.json',
    'LICENSE',
    'LICENCE',
    'LICENSE.md',
    'LICENCE.txt',
    'COPYING',
    'NOTICE',
    'AUTHORS',
    'CONTRIBUTORS.md',
    'PATENTS',
    'CHANGELOG.md',
    'CHANGES.txt',
    'HISTORY.rst',
    'NEWS',
    'README.txt',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'SUPPORT.md',
    'FUNDING.yml',
    'CITATION.cff',
    'MAINTAINERS',
    'AGENTS.md',
    'CLAUDE.md',
    'paseo.json',
    'notes/scratch.md',
    'src/build/NOTES.mdx',
    'bin/mac',
  ]) {
    const r = sel([p]);
    assert.equal(r.mode, 'select', p);
    assert.deepEqual(r.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js'], p);
    assert.deepEqual(r.tier2, [], p);
    assert.deepEqual(r.tier3, [], p);
  }

  // bin/release selects distribution tests (plus baseline + hygiene)
  const releaseSel = sel(['bin/release']);
  assert.equal(releaseSel.mode, 'select');
  assert.deepEqual(releaseSel.tier1, [
    'tests/cli/distribution.test.js',
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(releaseSel.tier2, []);
  assert.deepEqual(releaseSel.tier3, []);

  // Root public docs
  const readmeSel = sel(['README.md']);
  assert.deepEqual(readmeSel.tier1, [
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/playground/ids-plugins-ipc.test.js',
  ]);
  assert.deepEqual(readmeSel.tier2, []);
  assert.deepEqual(readmeSel.tier3, []);

  // Public-docs non-static content/themes/blocks select no site/code tests (baseline + hygiene only)
  for (const pdPath of [
    'public-docs/marketing/docs/pages/index.md',
    'public-docs/docs/docs/pages/getting-started/index.md',
    'public-docs/overview.md',
  ]) {
    const pd = sel([pdPath]);
    assert.equal(pd.mode, 'select', pdPath);
    assert.deepEqual(pd.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js'], pdPath);
    assert.deepEqual(pd.tier2, [], pdPath);
    assert.deepEqual(pd.tier3, [], pdPath);
  }

  // Public-docs marketing static installer scripts still select installer + distribution tests
  const staticInstaller = sel(['public-docs/marketing/static/install.sh']);
  assert.equal(staticInstaller.mode, 'select');
  assert.deepEqual(staticInstaller.tier1, [
    'tests/installer/install-sh.test.js',
    'tests/installer/delivery.test.js',
    'tests/cli/distribution.test.js',
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/installer/install-ps1.test.js',
  ]);
  assert.deepEqual(staticInstaller.tier2, []);
  assert.deepEqual(staticInstaller.tier3, []);

  // Bundled skill (SKILL.md and references/blocks.md)
  const guidance015 = sel([
    'public-docs/docs/docs/pages/agent-skill/index.md',
    'public-docs/docs/docs/pages/authoring/index.md',
    'public-docs/docs/docs/pages/getting-started/index.md',
    'skills/gutendocs/SKILL.md',
    'skills/gutendocs/references/blocks.md',
  ]);
  assert.ok(guidance015.tier1.includes('tests/skill/skill.test.js'));
  assert.ok(guidance015.tier1.includes('tests/cli/cli.test.js'));
  assert.deepEqual(guidance015.tier2, ['tests/skill/skill-build.e2e.test.js']);
  assert.deepEqual(guidance015.tier3, []);
  assert.ok(guidance015.omittedTier2Groups.length > 0);
  assert.ok(guidance015.omittedTier3Groups.length > 0);

  // bin/dev and bin/deploy
  const dev = sel(['bin/dev']);
  assert.deepEqual(dev.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js']);
  assert.deepEqual(dev.tier2, []);
  assert.deepEqual(dev.tier3, []);
  const depScript = sel(['bin/deploy']);
  assert.ok(depScript.tier1.includes('tests/runner/check-cache.test.js'));
  assert.ok(depScript.tier1.includes('tests/installer/delivery.test.js'));
  assert.deepEqual(depScript.tier2, []);
  assert.deepEqual(depScript.tier3, []);

  // CLI help: 0 Tier 2/3
  const cliHelp = sel(['src/cli/help.js']);
  assert.equal(cliHelp.mode, 'select');
  assert.deepEqual(cliHelp.tier2, []);
  assert.deepEqual(cliHelp.tier3, []);
  assert.ok(cliHelp.tier1.includes('tests/cli/help.test.js'));
  assert.ok(cliHelp.tier1.includes('tests/cli/cli.test.js'));
  assert.ok(cliHelp.tier1.includes('tests/skill/skill.test.js'));

  // CLI init
  const cliInit = sel(['src/cli/commands/init.js']);
  assert.deepEqual(cliInit.tier2, ['tests/build/gd14-metadata-discovery.e2e.test.js']);
  assert.deepEqual(cliInit.tier3, []);

  // CLI skill (Tier 1 only: cli + skill tests)
  const cliSkill = sel(['src/cli/commands/skill.js']);
  assert.equal(cliSkill.mode, 'select');
  assert.ok(cliSkill.tier1.includes('tests/cli/cli.test.js'));
  assert.ok(cliSkill.tier1.includes('tests/cli/help.test.js'));
  assert.ok(cliSkill.tier1.includes('tests/skill/skill.test.js'));
  assert.deepEqual(cliSkill.tier2, []);
  assert.deepEqual(cliSkill.tier3, []);

  // CLI scaffold (Tier 1 cli + Tier 2 theme E2E + Tier 3 block browser E2E)
  const cliScaffold = sel(['src/cli/commands/scaffold.js']);
  assert.equal(cliScaffold.mode, 'select');
  assert.ok(cliScaffold.tier1.includes('tests/cli/scaffold.test.js'));
  assert.ok(cliScaffold.tier1.includes('tests/cli/help.test.js'));
  assert.deepEqual(cliScaffold.tier2, ['tests/cli/scaffold.e2e.test.js']);
  assert.deepEqual(cliScaffold.tier3, ['tests/cli/scaffold-browser.e2e.test.js']);

  // CLI check
  const cliCheck = sel(['src/cli/commands/check.js']);
  assert.ok(cliCheck.tier1.includes('tests/cli/check.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/content/graph.test.js'));
  assert.ok(cliCheck.tier1.includes('tests/content/roundtrip.test.js'));
  assert.deepEqual(cliCheck.tier2, ['tests/cli/e2e-check-preview.test.js']);
  assert.deepEqual(cliCheck.tier3, []);

  // CLI build (selects both theme-compat split siblings)
  const cliBuild = sel(['src/cli/commands/build.js']);
  assert.deepEqual(cliBuild.tier2, [
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/theme/theme-compat-block.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/build/e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);
  assert.deepEqual(cliBuild.tier3, []);

  // CLI serve (Tier 1 cli + Tier 3 built-site browser E2E, zero Tier 2)
  const cliServe = sel(['src/cli/commands/serve.js']);
  assert.equal(cliServe.mode, 'select');
  assert.ok(cliServe.tier1.includes('tests/cli/serve.test.js'));
  assert.ok(cliServe.tier1.includes('tests/cli/help.test.js'));
  assert.deepEqual(cliServe.tier2, []);
  assert.deepEqual(cliServe.tier3, ['tests/cli/serve-browser.e2e.test.js']);

  // CLI edit/preview (selects preview tests, local WordPress runtime tests, and theme-compat siblings)
  const cliEdit = sel(['src/cli/commands/edit.js']);
  assert.ok(cliEdit.tier1.includes('tests/cli/preview.test.js'));
  assert.ok(cliEdit.tier1.includes('tests/playground/live-refresh-unit.test.js'));
  assert.deepEqual(cliEdit.tier2, [
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/theme/theme-compat-block.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/cli/e2e-check-preview.test.js',
  ]);
  assert.deepEqual(cliEdit.tier3, ['tests/playground/editor-browser.test.js']);

  // CLI index / progress
  for (const p of ['src/cli/index.js', 'src/cli/progress.js']) {
    const r = sel([p]);
    assert.equal(r.tier1.length, 44);
    assert.deepEqual(r.tier2, [
      'tests/playground/live-integration.test.js',
      'tests/cli/e2e-check-preview.test.js',
      'tests/build/blocks-theme.e2e.test.js',
      'tests/build/gd14-metadata-discovery.e2e.test.js',
      'tests/build/e2e.test.js',
      'tests/skill/skill-build.e2e.test.js',
    ]);
    assert.deepEqual(r.tier3, []);
  }

  // Build staging
  const buildStaging = sel(['src/build/staging.js']);
  assert.ok(buildStaging.tier1.includes('tests/build/unit.test.js'));
  assert.ok(buildStaging.tier1.includes('tests/installer/delivery.test.js'));
  assert.ok(buildStaging.tier2.includes('tests/build/e2e.test.js'));

  // Theme (bundled docs theme stays strictly scoped to bundled tests/theme/*)
  const theme = sel(['src/theme/theme.json']);
  assert.deepEqual(theme.tier1, [
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/theme/theme.test.js',
  ]);
  assert.deepEqual(theme.tier2, ['tests/theme/theme-live.e2e.test.js']);
  assert.deepEqual(theme.tier3, ['tests/theme/theme-browser.test.js']);

  // Blocks (editor-browser moved to Tier 3)
  const blocks = sel(['src/blocks/callout/editor.js']);
  assert.ok(blocks.tier1.includes('tests/blocks/content.test.js'));
  assert.ok(blocks.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.deepEqual(blocks.tier2, []);
  assert.deepEqual(blocks.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
  ]);

  // Tightened consumer-verified build & content sub-rules
  const roundtrip = sel(['src/content/roundtrip.js']);
  assert.equal(roundtrip.mode, 'select');
  assert.ok(roundtrip.tier1.includes('tests/content/roundtrip.test.js'));
  assert.ok(roundtrip.tier1.includes('tests/cli/check.test.js'));
  assert.ok(roundtrip.tier1.includes('tests/cli/cli.test.js'));
  assert.deepEqual(roundtrip.tier2, ['tests/cli/e2e-check-preview.test.js']);
  assert.deepEqual(roundtrip.tier3, []);

  const headings = sel(['src/content/headings.js']);
  assert.equal(headings.mode, 'select');
  assert.ok(headings.tier1.includes('tests/content/roundtrip.test.js'));
  assert.ok(headings.tier1.includes('tests/build/unit.test.js'));
  assert.ok(headings.tier1.includes('tests/cli/check.test.js'));
  assert.deepEqual(headings.tier2, [
    'tests/blocks/local-e2e.test.js',
    'tests/build/e2e.test.js',
  ]);
  assert.deepEqual(headings.tier3, []);

  const search = sel(['src/build/search.js']);
  assert.equal(search.mode, 'select');
  assert.deepEqual(search.tier1, [
    'tests/baseline.test.js',
    'tests/build/unit.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(search.tier2, [
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/e2e.test.js',
  ]);
  assert.deepEqual(search.tier3, ['tests/playground/core-blocks-browser.test.js']);

  const images = sel(['src/build/images.js']);
  assert.equal(images.mode, 'select');
  assert.ok(images.tier1.includes('tests/build/unit.test.js'));
  assert.deepEqual(images.tier2, [
    'tests/build/blocks-theme.e2e.test.js',
  ]);
  assert.deepEqual(images.tier3, []);

  const staticFiles = sel(['src/build/static-files.js']);
  assert.equal(staticFiles.mode, 'select');
  assert.ok(staticFiles.tier1.includes('tests/build/unit.test.js'));
  assert.ok(staticFiles.tier1.includes('tests/installer/delivery.test.js'));
  assert.deepEqual(staticFiles.tier2, []);
  assert.deepEqual(staticFiles.tier3, []);

  const redirects = sel(['src/build/redirects.js']);
  assert.equal(redirects.mode, 'select');
  assert.ok(redirects.tier1.includes('tests/build/redirects.test.js'));
  assert.ok(redirects.tier1.includes('tests/build/unit.test.js'));
  assert.ok(redirects.tier1.includes('tests/installer/delivery.test.js'));
  assert.deepEqual(redirects.tier2, [
    'tests/build/e2e.test.js',
  ]);
  assert.deepEqual(redirects.tier3, []);

  for (const metaMod of ['src/build/discovery.js', 'src/build/head.js']) {
    const r = sel([metaMod]);
    assert.equal(r.mode, 'select', metaMod);
    assert.deepEqual(r.tier1, [
      'tests/baseline.test.js',
      'tests/build/gd14-metadata-discovery.test.js',
      'tests/build/unit.test.js',
      'tests/hygiene.test.js',
    ], metaMod);
    assert.deepEqual(r.tier2, [
      'tests/build/gd14-metadata-discovery.e2e.test.js',
      'tests/build/e2e.test.js',
    ], metaMod);
    assert.deepEqual(r.tier3, [], metaMod);
  }

  const tocRule = sel(['src/build/toc.js']);
  assert.equal(tocRule.mode, 'select');
  assert.deepEqual(tocRule.tier1, [
    'tests/baseline.test.js',
    'tests/build/unit.test.js',
    'tests/content/graph.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(tocRule.tier2, [
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/theme/theme-compat-block.e2e.test.js',
    'tests/build/e2e.test.js',
  ]);
  assert.deepEqual(tocRule.tier3, []);

  // Playground narrow vs document-metadata.php vs shared bootstrap FULL
  const pgNarrow = sel([
    'src/playground/documents.js',
    'src/wp-bridge/assets/editor-sync.js',
    'src/wp-bridge/includes/reconcile.php',
    'src/wp-bridge/includes/site-editor.php',
  ]);
  assert.equal(pgNarrow.mode, 'select');
  assert.ok(pgNarrow.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.deepEqual(pgNarrow.tier2, [
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/theme/theme-compat-block.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/gd14-live-e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/patterns-navigation.e2e.test.js',
    'tests/playground/page-ordering-live.e2e.test.js',
  ]);
  assert.deepEqual(pgNarrow.tier3, [
    'tests/playground/site-editor-browser.test.js',
    'tests/playground/core-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/playground/patterns-navigation-browser.test.js',
    'tests/playground/media-library-browser.test.js',
    'tests/playground/page-ordering-browser.test.js',
    'tests/playground/gd29-refresh-handoff-browser.test.js',
    'tests/playground/gd29-admin-network-browser.test.js',
    'tests/playground/gd29-dirty-guards-browser.test.js',
  ]);

  const portableRefsSel = sel(['src/wp-bridge/includes/portable-refs.php']);
  assert.equal(portableRefsSel.mode, 'select');
  assert.ok(portableRefsSel.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.ok(portableRefsSel.tier2.includes('tests/build/patterns-navigation.e2e.test.js'));
  assert.ok(portableRefsSel.tier3.includes('tests/playground/patterns-navigation-browser.test.js'));
  assert.ok(portableRefsSel.tier3.includes('tests/playground/site-editor-browser.test.js'));
  const patternsBrowserSelf = sel(['tests/playground/patterns-navigation-browser.test.js']);
  assert.deepEqual(patternsBrowserSelf.tier2, []);
  assert.deepEqual(patternsBrowserSelf.tier3, ['tests/playground/patterns-navigation-browser.test.js']);
  const patternsBuildSelf = sel(['tests/build/patterns-navigation.e2e.test.js']);
  assert.deepEqual(patternsBuildSelf.tier2, ['tests/build/patterns-navigation.e2e.test.js']);
  assert.deepEqual(patternsBuildSelf.tier3, []);

  const mediaLibSel = sel(['src/wp-bridge/includes/media-library.php']);
  assert.equal(mediaLibSel.mode, 'select');
  assert.ok(mediaLibSel.tier1.includes('tests/wp-bridge/document-metadata.test.js'));
  assert.ok(mediaLibSel.tier3.includes('tests/playground/media-library-browser.test.js'));
  const mediaLibSelf = sel(['tests/playground/media-library-browser.test.js']);
  assert.deepEqual(mediaLibSelf.tier2, []);
  assert.deepEqual(mediaLibSelf.tier3, ['tests/playground/media-library-browser.test.js']);

  assert.equal(
    sel(['src/wp-bridge/includes/site-editor.php']).tier3.includes('tests/playground/site-editor-browser.test.js'),
    true,
  );
  assert.equal(
    sel(['src/playground/documents.js']).tier3.includes('tests/playground/site-editor-browser.test.js'),
    true,
  );
  const siteEditorSelf = sel(['tests/playground/site-editor-browser.test.js']);
  assert.deepEqual(siteEditorSelf.tier2, []);
  assert.deepEqual(siteEditorSelf.tier3, ['tests/playground/site-editor-browser.test.js']);

  const coreBlocksSelf = sel(['tests/playground/core-blocks-browser.test.js']);
  assert.deepEqual(coreBlocksSelf.tier2, []);
  assert.deepEqual(coreBlocksSelf.tier3, ['tests/playground/core-blocks-browser.test.js']);

  const contentCssSel = sel(['src/content/css.js']);
  assert.equal(contentCssSel.mode, 'select');
  assert.equal(contentCssSel.tier3.length, TIER3_LPT_ORDER.length);
  assert.equal(contentCssSel.tier3.includes('tests/playground/core-blocks-browser.test.js'), true);

  for (const relevantPath of [
    'src/build/assets.js',
    'src/build/html-utils.js',
    'src/build/index.js',
    'src/build/client.js',
    'src/build/search.js',
    'src/playground/documents.js',
    'src/playground/ipc.js',
    'src/wp-bridge/includes/site-editor.php',
    'src/wp-bridge/includes/document-metadata.php',
    'src/wp-bridge/includes/sync.php',
    'src/wp-bridge/includes/reconcile.php',
    'src/wp-bridge/includes/ipc.php',
    'src/wp-bridge/includes/auth.php',
  ]) {
    assert.equal(
      sel([relevantPath]).tier3.includes('tests/playground/core-blocks-browser.test.js'),
      true,
      `expected ${relevantPath} to select tests/playground/core-blocks-browser.test.js`,
    );
  }

  for (const narrowUnrelatedPath of [
    'src/wp-bridge/includes/local-frontend.php',
    'src/playground/page-ordering.js',
    'src/wp-bridge/includes/page-ordering.php',
    'src/build/images.js',
    'src/build/static-files.js',
    'src/build/redirects.js',
    'src/build/discovery.js',
    'src/build/head.js',
    'src/build/toc.js',
  ]) {
    assert.equal(
      sel([narrowUnrelatedPath]).tier3.includes('tests/playground/core-blocks-browser.test.js'),
      false,
      `expected narrow rule ${narrowUnrelatedPath} not to select tests/playground/core-blocks-browser.test.js`,
    );
  }

  const docMeta = sel(['src/wp-bridge/includes/document-metadata.php']);
  assert.equal(docMeta.mode, 'select');
  assert.deepEqual(docMeta.tier2, [
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/theme/theme-compat-block.e2e.test.js',
    'tests/playground/plugin-compat.e2e.test.js',
    'tests/playground/live-integration.test.js',
    'tests/playground/gd14-live-e2e.test.js',
    'tests/cli/e2e-check-preview.test.js',
    'tests/build/blocks-theme.e2e.test.js',
    'tests/build/gd14-metadata-discovery.e2e.test.js',
    'tests/build/e2e.test.js',
    'tests/build/patterns-navigation.e2e.test.js',
    'tests/playground/page-ordering-live.e2e.test.js',
  ]);
  assert.deepEqual(docMeta.tier3, [
    'tests/playground/core-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/playground/patterns-navigation-browser.test.js',
    'tests/playground/media-library-browser.test.js',
    'tests/playground/page-ordering-browser.test.js',
    'tests/playground/gd29-refresh-handoff-browser.test.js',
    'tests/playground/gd29-admin-network-browser.test.js',
    'tests/playground/gd29-dirty-guards-browser.test.js',
  ]);

  // GD-23 page ordering narrow rules
  const poNode = sel(['src/playground/page-ordering.js']);
  assert.equal(poNode.mode, 'select');
  assert.ok(poNode.tier1.includes('tests/playground/page-ordering-unit.test.js'));
  assert.ok(poNode.tier1.includes('tests/wp-bridge/page-ordering.test.js'));
  assert.ok(poNode.tier1.includes('tests/build/unit.test.js'));
  assert.ok(poNode.tier2.includes('tests/build/hierarchy-order.e2e.test.js'));
  assert.ok(poNode.tier2.includes('tests/playground/page-ordering-live.e2e.test.js'));
  assert.ok(poNode.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(poNode.tier2.includes('tests/theme/theme-compat-block.e2e.test.js'));
  assert.ok(poNode.tier3.includes('tests/playground/page-ordering-browser.test.js'));

  for (const poBridgeFile of [
    'src/wp-bridge/includes/page-ordering.php',
    'src/wp-bridge/assets/page-ordering.js',
  ]) {
    const r = sel([poBridgeFile]);
    assert.equal(r.mode, 'select', poBridgeFile);
    assert.ok(r.tier1.includes('tests/wp-bridge/page-ordering.test.js'), poBridgeFile);
    assert.ok(r.tier2.includes('tests/playground/page-ordering-live.e2e.test.js'), poBridgeFile);
    assert.ok(r.tier3.includes('tests/playground/page-ordering-browser.test.js'), poBridgeFile);
  }

  for (const bootstrapFile of [
    'src/playground/wp-install.js',
    'src/playground/runner.js',
    'src/playground/wp-version.js',
    'src/playground/plugins.js',
    'src/playground/loopback-guard.js',
    'src/playground/ids.js',
    'src/playground/index.js',
    'src/wp-bridge/gutendocs-bridge.php',
    'src/wp-bridge/health-probe.php',
    'src/wp-bridge/includes/import.php',
    'src/wp-bridge/README.md',
  ]) {
    const r = sel([bootstrapFile]);
    assert.equal(r.mode, 'full', bootstrapFile);
    assert.equal(r.escalated, true, bootstrapFile);
  }

  // Content leaf vs core content/config
  const contentCheck = sel(['src/content/check.js']);
  assert.equal(contentCheck.mode, 'select');
  assert.ok(contentCheck.tier1.includes('tests/content/roundtrip.test.js'));
  assert.ok(contentCheck.tier1.includes('tests/cli/check.test.js'));
  assert.deepEqual(contentCheck.tier2, ['tests/cli/e2e-check-preview.test.js']);
  assert.deepEqual(contentCheck.tier3, []);

  const contentCore = sel(['src/content/markdown.js']);
  assert.equal(contentCore.mode, 'select');
  assert.equal(contentCore.tier1.length, 44);
  assert.ok(!contentCore.tier2.includes('tests/theme/theme-live.e2e.test.js'));
  assert.equal(contentCore.tier2.length, TIER2_LPT_ORDER.length - 1);
  assert.equal(contentCore.tier3.length, TIER3_LPT_ORDER.length);

  const contentPatterns = sel(['src/content/patterns.js']);
  assert.equal(contentPatterns.mode, 'select');
  assert.equal(contentPatterns.tier1.length, 44);
  assert.equal(contentPatterns.tier2.length, TIER2_LPT_ORDER.length - 1);
  assert.equal(contentPatterns.tier3.length, TIER3_LPT_ORDER.length);

  // Real repo graph check: src/config/index.js keeps ALL Tier 1 + ALL Tier 2 (including theme-live.e2e) + ALL Tier 3
  const realTests = discoverTests(REPO_ROOT);
  const realClassified = classifyTests(realTests);
  const realGraph = buildImportGraph(REPO_ROOT);
  const configCoreReal = sel(['src/config/index.js'], realTests, realGraph);
  assert.equal(configCoreReal.mode, 'select');
  assert.equal(configCoreReal.tier1.length, realClassified.tier1.length);
  assert.equal(configCoreReal.tier2.length, realClassified.tier2.length);
  assert.equal(configCoreReal.tier2.includes('tests/theme/theme-live.e2e.test.js'), true);
  assert.equal(configCoreReal.tier3.length, realClassified.tier3.length);

  // Real repo graph check: src/cli/commands/skill.js and src/cli/commands/scaffold.js stay isolated
  const realSkillSel = sel(['src/cli/commands/skill.js'], realTests, realGraph);
  assert.equal(realSkillSel.mode, 'select');
  assert.ok(realSkillSel.tier1.includes('tests/skill/skill.test.js'));
  assert.deepEqual(realSkillSel.tier2, []);
  assert.deepEqual(realSkillSel.tier3, []);

  const realScaffoldSel = sel(['src/cli/commands/scaffold.js'], realTests, realGraph);
  assert.equal(realScaffoldSel.mode, 'select');
  assert.ok(realScaffoldSel.tier1.includes('tests/cli/scaffold.test.js'));
  assert.deepEqual(realScaffoldSel.tier2, ['tests/cli/scaffold.e2e.test.js']);
  assert.deepEqual(realScaffoldSel.tier3, ['tests/cli/scaffold-browser.e2e.test.js']);

  const realServeSel = sel(['src/cli/commands/serve.js'], realTests, realGraph);
  assert.equal(realServeSel.mode, 'select');
  assert.ok(realServeSel.tier1.includes('tests/cli/serve.test.js'));
  assert.deepEqual(realServeSel.tier2, []);
  assert.deepEqual(realServeSel.tier3, ['tests/cli/serve-browser.e2e.test.js']);

  // Real repo graph check: tests/runner/* and bin/check stay strictly Tier 1 and never leak E2E tiers
  const realRunnerTests = realTests.filter((f) => f.startsWith('tests/runner/') && f.endsWith('.test.js'));
  for (const [changed, extraTier1] of [
    ['tests/runner/select-tests.js', []],
    ['bin/check', ['tests/installer/delivery.test.js']],
  ]) {
    const r = sel([changed], realTests, realGraph);
    assert.equal(r.mode, 'select', changed);
    assert.equal(r.escalated, false, changed);
    for (const expected of [...realRunnerTests, ...extraTier1]) {
      assert.ok(r.tier1.includes(expected), `${changed} must select ${expected}`);
    }
    assert.deepEqual(r.tier2, [], changed);
    assert.deepEqual(r.tier3, [], changed);
  }
  for (const args of [[realTests, realGraph], []]) {
    const single = sel(['tests/runner/select-tests.test.js'], ...args);
    assert.equal(single.mode, 'select');
    assert.deepEqual(single.tier1, [
      'tests/runner/select-tests.test.js',
      'tests/baseline.test.js',
      'tests/hygiene.test.js',
    ]);
    assert.deepEqual(single.tier2, []);
    assert.deepEqual(single.tier3, []);
  }

  // Infra files trigger FULL; bin/check and tests/runner/* stay scoped to runner tests
  for (const infra of [
    'bin/merge',
    'bin/sync-public',
    '.githooks/pre-push',
    'package.json',
    'package-lock.json',
  ]) {
    const r = sel([infra]);
    assert.equal(r.mode, 'full', infra);
    assert.equal(r.escalated, true, infra);
  }

  const expectedRunnerTier1 = [
    'tests/runner/check-cache.test.js',
    'tests/runner/select-tests.test.js',
    'tests/runner/continue-retry.test.js',
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
    'tests/runner/file-cache.test.js',
  ];
  for (const [changed, expectedTier1] of [
    ['tests/runner/select-tests.js', expectedRunnerTier1],
    ['tests/runner/run-tests.js', expectedRunnerTier1],
    ['tests/runner/check-cache.js', expectedRunnerTier1],
    ['tests/runner/file-cache.js', expectedRunnerTier1],
    ['tests/runner/fixture-helpers.js', expectedRunnerTier1],
    ['tests/runner/case-filter.mjs', expectedRunnerTier1],
    ['bin/check', [...expectedRunnerTier1.slice(0, 3), 'tests/installer/delivery.test.js', ...expectedRunnerTier1.slice(3)]],
  ]) {
    const r = sel([changed]);
    assert.equal(r.mode, 'select', changed);
    assert.equal(r.escalated, false, changed);
    assert.deepEqual(r.tier1, expectedTier1, changed);
    assert.deepEqual(r.tier2, [], changed);
    assert.deepEqual(r.tier3, [], changed);
  }
});

test('selectTests maps split e2e targets cleanly onto pre-split legacy files', () => {
  const preSkill = selectTests({
    mode: 'select',
    changedFiles: ['skills/gutendocs/SKILL.md'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.deepEqual(preSkill.tier2, ['tests/skill/skill.test.js']);

  const preTheme = selectTests({
    mode: 'select',
    changedFiles: ['src/content/markdown.js'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(!preTheme.tier2.includes('tests/theme/theme.test.js'));

  const preBlockMeta = selectTests({
    mode: 'select',
    changedFiles: ['src/blocks/callout/block.json'],
    allTests: PRE_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(preBlockMeta.tier2.includes('tests/build/e2e.test.js'));
  assert.ok(!preBlockMeta.tier2.includes('tests/build/blocks-theme.e2e.test.js'));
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

  const realTests = discoverTests(REPO_ROOT);
  const realClassified = classifyTests(realTests);
  assert.ok(realTests.length > 0, 'real repo must contain test files');
  for (const f of realTests) {
    const memberships =
      (realClassified.tier1Set.has(f) ? 1 : 0) +
      (realClassified.tier2Set.has(f) ? 1 : 0) +
      (realClassified.tier3Set.has(f) ? 1 : 0);
    assert.equal(memberships, 1, `${f} must belong to exactly one tier`);
  }
  assert.equal(
    realClassified.tier1Set.size + realClassified.tier2Set.size + realClassified.tier3Set.size,
    realClassified.allSet.size,
  );
  for (const t of TIER1_LPT_ORDER) {
    assert.equal(realClassified.tier1Set.has(t), true, `TIER1_LPT_ORDER entry ${t} must exist in real tier1`);
  }
  for (const t of TIER2_LPT_ORDER) {
    assert.equal(realClassified.tier2Set.has(t), true, `TIER2_LPT_ORDER entry ${t} must exist in real tier2`);
  }
  for (const t of TIER3_LPT_ORDER) {
    assert.equal(realClassified.tier3Set.has(t), true, `TIER3_LPT_ORDER entry ${t} must exist in real tier3`);
  }
  assert.equal(realClassified.tier1Set.has('tests/baseline.test.js'), true);
  assert.equal(realClassified.tier1Set.has('tests/hygiene.test.js'), true);
  const realGraph = buildImportGraph(REPO_ROOT);

  // static-delivery helper -> delivery.test.js (Tier 1)
  const staticDeliverySel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/installer/static-delivery.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(staticDeliverySel.mode, 'select');
  assert.deepEqual(staticDeliverySel.tier1, [
    'tests/installer/delivery.test.js',
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(staticDeliverySel.tier2, []);
  assert.deepEqual(staticDeliverySel.tier3, []);

  // compat-fixtures helper -> split theme-compat siblings only
  const compatFixtureSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/helpers/compat-fixtures.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(compatFixtureSel.mode, 'select');
  assert.ok(compatFixtureSel.tier2.includes('tests/theme/theme-compat-block.e2e.test.js'));
  assert.ok(compatFixtureSel.tier2.includes('tests/theme/theme-compat-classic.e2e.test.js'));

  // theme fixture -> theme, code-copy-browser (Tier 3), build/unit, build/redirects
  const themeFixtureSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/theme/fixture.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(themeFixtureSel.tier1.includes('tests/theme/theme.test.js'));
  assert.ok(themeFixtureSel.tier3.includes('tests/blocks/code-copy-browser.test.js'));
  assert.ok(themeFixtureSel.tier3.includes('tests/theme/theme-browser.test.js'));
  assert.ok(themeFixtureSel.tier1.includes('tests/build/unit.test.js'));
  assert.ok(themeFixtureSel.tier1.includes('tests/build/redirects.test.js'));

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

  // src/build/toc.js -> tests/content/graph.test.js via tightened rule
  const tocSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/build/toc.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(tocSel.tier1.includes('tests/content/graph.test.js'));

  // src/build/staging.js -> tests/build/unit.test.js, tests/installer/delivery.test.js, and tests/build/e2e.test.js
  const stagingSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/build/staging.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.ok(stagingSel.tier1.includes('tests/build/unit.test.js'));
  assert.ok(stagingSel.tier1.includes('tests/installer/delivery.test.js'));
  assert.ok(stagingSel.tier2.includes('tests/build/e2e.test.js'));

  // src/cli/browser.js (unruled file) -> resolved via reverse ESM lookup without leaking into src/cli/index.js
  const browserSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['src/cli/browser.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(browserSel.mode, 'select');
  assert.ok(browserSel.tier1.includes('tests/cli/preview.test.js'));
  assert.ok(browserSel.tier1.includes('tests/cli/progress-wiring.test.js'));
  assert.ok(browserSel.tier1.includes('tests/cli/serve.test.js'));
  assert.ok(browserSel.tier2.includes('tests/playground/live-integration.test.js'));
  assert.ok(browserSel.tier2.includes('tests/cli/e2e-check-preview.test.js'));
  assert.ok(browserSel.tier3.includes('tests/playground/editor-browser.test.js'));
  assert.ok(browserSel.tier3.includes('tests/cli/serve-browser.e2e.test.js'));
  assert.ok(!browserSel.tier2.includes('tests/blocks/local-e2e.test.js'));
  assert.ok(!browserSel.tier2.includes('tests/build/e2e.test.js'));

  // Fixture change selects consumers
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

  assert.ok(classifyTests(realTests).tier1Set.has('tests/cli/distribution.test.js'));
  assert.equal(
    selectTests({ repoRoot: REPO_ROOT, mode: 'select', changedFiles: ['src/cli/version.js'], allTests: realTests, importGraph: realGraph }).mode,
    'full',
  );
  assert.equal(
    selectTests({ repoRoot: REPO_ROOT, mode: 'select', changedFiles: ['bin/sync-public'], allTests: realTests, importGraph: realGraph }).mode,
    'full',
  );
  const distTestSel = selectTests({
    repoRoot: REPO_ROOT,
    mode: 'select',
    changedFiles: ['tests/cli/distribution.test.js'],
    allTests: realTests,
    importGraph: realGraph,
  });
  assert.equal(distTestSel.mode, 'select');
  assert.deepEqual(distTestSel.tier1, [
    'tests/cli/distribution.test.js',
    'tests/baseline.test.js',
    'tests/hygiene.test.js',
  ]);
  assert.deepEqual(distTestSel.tier2, []);
  assert.deepEqual(distTestSel.tier3, []);
});

test('multi-hop test helper and orphan helper fallback work', async () => {
  await withTempDirAsync('gutendocs-sel-helper-', async (dir) => {
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/helpers/base-helper.js', 'export const x = 1;\n');
    writeFile(dir, 'tests/helpers/sub-helper.js', "import { x } from './base-helper.js'; export const y = x;\n");
    writeFile(dir, 'tests/cli/sample.test.js', "import { y } from '../helpers/sub-helper.js';\n");
    writeFile(dir, 'tests/helpers/orphan.js', 'export const unused = true;\n');

    const sel = selectTests({
      repoRoot: dir,
      mode: 'select',
      changedFiles: ['tests/helpers/base-helper.js'],
    });
    assert.equal(sel.mode, 'select');
    assert.deepEqual(sel.selected, ['tests/baseline.test.js', 'tests/cli/sample.test.js']);

    const orphan = selectTests({
      repoRoot: dir,
      mode: 'select',
      changedFiles: ['tests/helpers/orphan.js'],
    });
    assert.equal(orphan.mode, 'full');
    assert.equal(orphan.fallback, true);
  });
});

test('changed split test runs itself and deletions/renames/combined diffs behave conservatively', () => {
  const gd29Control = selectTests({
    mode: 'select',
    changedFiles: ['tests/playground/gd29-refresh-handoff-browser.test.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.deepEqual(gd29Control.tier2, []);
  assert.deepEqual(gd29Control.tier3, ['tests/playground/gd29-refresh-handoff-browser.test.js']);

  const previewControl = selectTests({
    mode: 'select',
    changedFiles: ['tests/cli/preview.test.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.ok(previewControl.tier1.includes('tests/cli/preview.test.js'));
  assert.deepEqual(previewControl.tier2, []);
  assert.deepEqual(previewControl.tier3, []);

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

  const combined = selectTests({
    mode: 'select',
    changedFiles: parsed,
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.equal(combined.mode, 'select');
  assert.deepEqual(combined.deletedTestFiles, ['tests/cli/removed.test.js']);
  assert.deepEqual(combined.tier2, ['tests/skill/skill-build.e2e.test.js']);
  assert.deepEqual(combined.tier3, []);

  const escalated = selectTests({
    mode: 'select',
    changedFiles: ['internal-docs/notes.md', 'src/playground/runner.js'],
    allTests: POST_SPLIT_TESTS,
    importGraph: emptyGraph(),
  });
  assert.equal(escalated.mode, 'full');
  assert.equal(escalated.escalated, true);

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
    evaluateTwoSidedMerge(['src/cli/help.js'], [['internal-docs/a.md', '.paseo-factory/workers/po/memory.md']]).escalateToFull,
    false,
  );
  assert.equal(
    evaluateTwoSidedMerge(['README.md'], [['AGENTS.md']]).escalateToFull,
    true,
  );

  await withTempDirAsync('gutendocs-sel-git-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/cli/help.test.js', '');
    writeFile(dir, 'tests/playground/ids-plugins-ipc.test.js', '');
    writeFile(dir, 'tests/build/e2e.test.js', '');
    writeFile(dir, 'src/cli/help.js', 'export const help = "v1";\n');
    writeFile(dir, 'internal-docs/log.md', 'start\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    const mb = git(dir, ['rev-parse', 'HEAD']).trim();

    git(dir, ['checkout', '-b', 'branch-a']);
    writeFile(dir, 'src/cli/help.js', 'export const help = "v2";\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'help change']);
    const branchA = git(dir, ['rev-parse', 'HEAD']).trim();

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
  await withTempDirAsync('gutendocs-auto-merge-', async (dir) => {
    git(dir, ['init', '-b', 'main']);
    writeFile(dir, 'README.md', '# Init\n');
    writeFile(dir, 'tests/baseline.test.js', '');
    writeFile(dir, 'tests/cli/help.test.js', '');
    writeFile(dir, 'tests/playground/ids-plugins-ipc.test.js', '');
    writeFile(dir, 'tests/build/e2e.test.js', '');
    writeFile(dir, 'src/cli/help.js', 'export const help = "v1";\n');
    writeFile(dir, 'internal-docs/log.md', 'start\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);

    git(dir, ['checkout', '-b', 'branch-help']);
    writeFile(dir, 'src/cli/help.js', 'export const help = "v2";\n');
    git(dir, ['add', 'src/cli/help.js']);
    git(dir, ['commit', '-m', 'update help']);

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

    const pushedMergeSha = git(dir, ['rev-parse', 'HEAD']).trim();
    git(dir, ['update-ref', 'refs/remotes/origin/main', pushedMergeSha]);
    const alreadyPushed = resolveSelection({ repoRoot: dir, mode: 'select' });
    assert.equal(alreadyPushed.mode, 'full');
    assert.equal(alreadyPushed.fallback, true);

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

test('run-tests.js parses 3-tier args, executes Tier 2 in strict LPT order, continues by default, honors --fail-fast, and writes timing JSON', async () => {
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
    '--tier1-concurrency', '4',
    '--tier2-concurrency=2',
    '--tier3-concurrency', '1',
    '--heavy-concurrency=3',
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
  assert.equal(parsed.tier1Concurrency, 4);
  assert.equal(parsed.tier2Concurrency, 2);
  assert.equal(parsed.tier3Concurrency, 1);
  assert.equal(parsed.heavyConcurrency, 3);
  assert.equal(parsed.timingJson, 'tmp/timing.json');
  assert.deepEqual(parsed.passthroughArgs, ['--test-name-pattern=foo']);
  assert.equal(parseRunnerArgs(['--tier1']).mode, 'tier1');
  assert.equal(parseRunnerArgs(['--tier2']).mode, 'tier2');
  assert.equal(parseRunnerArgs(['--tier3']).mode, 'tier3');
  assert.equal(parseRunnerArgs(['--fast']).mode, 'fast');

  const retryParsed = parseRunnerArgs(['--retry-run', '20261224-120000-abcdef', '--case', 'f1', '--case=f2']);
  assert.equal(retryParsed.mode, 'retry-run');
  assert.equal(retryParsed.retryRun, '20261224-120000-abcdef');
  assert.deepEqual(retryParsed.caseIds, ['f1', 'f2']);
  assert.equal(parseRunnerArgs(['--retry-failed', '20261224-120000-abcdef']).mode, 'retry-failed');
  const onlyParsed = parseRunnerArgs([
    '--only', 'tests/playground/gd29-refresh-handoff-browser.test.js::GD-29 > moved-file rescue',
    '--only=tests/baseline.test.js::dup#2',
    '--slow-case-ms=60000',
  ]);
  assert.equal(onlyParsed.mode, 'only');
  assert.equal(onlyParsed.slowCaseMs, 60_000);
  assert.deepEqual(onlyParsed.onlySpecs, [
    {
      file: 'tests/playground/gd29-refresh-handoff-browser.test.js',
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
  assert.throws(() => parseRunnerArgs(['--tier1', '--tier2']));
  assert.throws(() => parseRunnerArgs(['--tier2', '--tier3']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc', '--full']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc', '--explain']));
  assert.throws(() => parseRunnerArgs(['--retry-run', 'abc']));
  assert.throws(() => parseRunnerArgs(['--case', 'f1']));
  assert.throws(() => parseRunnerArgs(['--concurrency=0']));
  assert.throws(() => parseRunnerArgs(['--heavy-concurrency=0']));
  assert.throws(() => parseRunnerArgs(['--hang-timeout-ms=0']));
  assert.throws(() => parseRunnerArgs(['--files=']));

  // LPT pool preserves exact passed order
  const started = [];
  const poolRes = await runTier2LptPool({
    repoRoot: REPO_ROOT,
    files: [
      'tests/theme/theme-compat-classic.e2e.test.js',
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
    'tests/theme/theme-compat-classic.e2e.test.js',
    'tests/blocks/local-e2e.test.js',
    'tests/build/e2e.test.js',
  ]);
  assert.equal(poolRes.failed.length, 0);

  await withTempDirAsync('gutendocs-runner-exec-', async (dir) => {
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

  const bigPrefix = 'x'.repeat(2 * 1024 * 1024 + 256);
  const tailed = appendCaptureTail(bigPrefix, '\nEMFILE: too many open files\n');
  assert.equal(tailed.length, 2 * 1024 * 1024);
  assert.ok(detectResourceErrors(tailed).some((h) => h.code === 'EMFILE'));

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

  await withTempDirAsync('gutendocs-emfile-', async (dir) => {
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

  await withTempDirAsync('gutendocs-sigkill-', async (dir) => {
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

test('bin/check --explain is read-only while --fast and failed re-check clear .git/check-passed and block pre-push', { skip: !hasInternalBinScripts }, async () => {
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-bin-check-stamp-' });
  try {
    const { repoDir: dir } = fx;
    const head = fx.git(['rev-parse', 'HEAD']).trim();
    const stampPath = path.join(dir, '.git', 'check-passed');

    // (a) --explain on unstamped commit creates no stamp and pre-push rejects
    const explainUnstamped = await fx.runCmdAsync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md']);
    assert.equal(explainUnstamped.status, 0, explainUnstamped.stderr);
    assert.match(explainUnstamped.stdout, /mode=select/);
    assert.equal(existsSync(stampPath), false, '--explain must not create .git/check-passed');
    assert.equal(fx.countLines(fx.tier2Marker), 0, '--explain must not execute tests');
    const prePushUnstamped = fx.runPrePush(head);
    assert.notEqual(prePushUnstamped.status, 0);
    assert.match(prePushUnstamped.stderr, /Run \.\/bin\/check on a clean commit before pushing/);

    // (b) --explain (and explicit --full --explain) preserves valid exact stamp
    writeFileSync(stampPath, `${head}\n`, 'utf8');
    const explainStamped = await fx.runCmdAsync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md']);
    assert.equal(explainStamped.status, 0, explainStamped.stderr);
    assert.match(explainStamped.stdout, /mode=select/);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(fx.runPrePush(head).status, 0);

    const explainFullProc = await fx.runCmdAsync('bash', ['bin/check', '--full', '--explain']);
    assert.equal(explainFullProc.status, 0, explainFullProc.stderr);
    assert.match(explainFullProc.stdout, /mode=full/);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head);
    assert.equal(fx.runPrePush(head).status, 0);

    // (c) --explain with stale previous-commit stamp never grants stamp for new HEAD
    fx.git(['checkout', '-b', 'feature']);
    writeFile(dir, 'AGENTS.md', '# Agents updated\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'update agents']);
    const secondHead = fx.git(['rev-parse', 'HEAD']).trim();
    assert.notEqual(secondHead, head);
    const explainStale = await fx.runCmdAsync('bash', ['bin/check', '--explain', '--files', 'AGENTS.md']);
    assert.equal(explainStale.status, 0, explainStale.stderr);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), head);
    assert.notEqual(fx.runPrePush(secondHead).status, 0);

    // Default bare bin/check runs --select, skips Tier 2 for AGENTS.md-only diff, stamps secondHead
    fx.resetMarkers();
    const defaultSelectProc = await fx.runCmdAsync('bash', ['bin/check']);
    assert.equal(defaultSelectProc.status, 0, defaultSelectProc.stderr + defaultSelectProc.stdout);
    assert.match(defaultSelectProc.stdout, /mode=select/);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), secondHead);
    assert.equal(fx.runPrePush(secondHead).status, 0);

    // Explicit --full with failing Tier 2 clears prior stamp
    writeFileSync(fx.failTier2Flag, '1', 'utf8');
    fx.resetMarkers();
    const explicitFullProc = await fx.runCmdAsync('bash', ['bin/check', '--full']);
    assert.notEqual(explicitFullProc.status, 0);
    assert.match(explicitFullProc.stdout, /mode=full/);
    assert.equal(fx.countLines(fx.tier2Marker), 2);
    assert.equal(existsSync(stampPath), false);
    rmSync(fx.failTier2Flag, { force: true });

    const repoPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(repoPkg.scripts?.test, 'node tests/runner/run-tests.js --full');

    // (d) --fast clears stamp, runs Tier 1 only, blocks pre-push
    fx.resetMarkers();
    writeFileSync(stampPath, `${secondHead}\n`, 'utf8');
    const fastProc = await fx.runCmdAsync('bash', ['bin/check', '--fast']);
    assert.equal(fastProc.status, 0, fastProc.stderr + fastProc.stdout);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(existsSync(stampPath), false);
    assert.notEqual(fx.runPrePush(secondHead).status, 0);

    // (e) Failed automatic re-check on pre-stamped HEAD clears stamp and blocks pre-push
    writeFileSync(fx.failTier1Flag, '1', 'utf8');
    writeFileSync(stampPath, `${secondHead}\n`, 'utf8');
    const failProc = await fx.runCmdAsync('bash', ['bin/check']);
    assert.notEqual(failProc.status, 0);
    assert.equal(existsSync(stampPath), false);
    assert.notEqual(fx.runPrePush(secondHead).status, 0);
  } finally {
    fx.cleanup();
  }
});

test('bin/check forbids stamping on any manual scope override while stamping automatic branch and 2-parent merge runs', { skip: !hasInternalBinScripts }, async () => {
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

  // Run all 8 manual scope override checks concurrently in isolated fixture clones
  await runPool(manualCases, 4, async (args) => {
    const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-manual-override-' });
    try {
      const { repoDir: dir } = fx;
      fx.git(['checkout', '-b', 'feat']);
      writeFile(dir, 'AGENTS.md', '# Agents v2\n');
      fx.git(['add', 'AGENTS.md']);
      fx.git(['commit', '-m', 'update agents']);
      const featSha = fx.git(['rev-parse', 'HEAD']).trim();
      const stampPath = path.join(dir, '.git', 'check-passed');
      writeFileSync(stampPath, `${featSha}\n`, 'utf8');

      const proc = await fx.runCmdAsync('bash', ['bin/check', ...args]);
      assert.equal(proc.status, 0, `${args.join(' ')} failed: ${proc.stderr}${proc.stdout}`);
      assert.match(proc.stdout, /not stamped; manual scope override cannot authorize git push/, args.join(' '));
      assert.equal(existsSync(stampPath), false, `${args.join(' ')} must clear prior stamp and write no stamp`);
      assert.notEqual(fx.runPrePush(featSha).status, 0, `pre-push must reject after ${args.join(' ')}`);
    } finally {
      fx.cleanup();
    }
  });

  // --explain read-only + automatic branch + 1-sided merge + 2-sided merge in one fixture repo
  const fx = await cloneFixtureRepo({ preChecked: false, prefix: 'gd-merge-stamp-' });
  try {
    const { repoDir: dir } = fx;
    fx.git(['checkout', '-b', 'feat']);
    writeFile(dir, 'AGENTS.md', '# Agents v2\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'update agents']);
    const featSha = fx.git(['rev-parse', 'HEAD']).trim();
    const stampPath = path.join(dir, '.git', 'check-passed');

    for (const explainArgs of [
      ['--explain', '--files', 'AGENTS.md'],
      ['--explain', '--base', 'HEAD~1'],
    ]) {
      writeFileSync(stampPath, `${featSha}\n`, 'utf8');
      const proc = await fx.runCmdAsync('bash', ['bin/check', ...explainArgs]);
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
      assert.equal(readFileSync(stampPath, 'utf8').trim(), featSha);
      assert.equal(fx.runPrePush(featSha).status, 0);
    }

    // Automatic branch check skips Tier 2 and stamps HEAD
    fx.resetMarkers();
    rmSync(stampPath, { force: true });
    const autoBranchProc = await fx.runCmdAsync('bash', ['bin/check']);
    assert.equal(autoBranchProc.status, 0, autoBranchProc.stderr + autoBranchProc.stdout);
    assert.match(autoBranchProc.stdout, /mode=select/);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), featSha);
    assert.equal(fx.runPrePush(featSha).status, 0);

    // 1-sided internal-note merge on main
    fx.git(['checkout', 'main']);
    writeFile(dir, 'internal-docs/notes.md', 'note v2\n');
    fx.git(['add', 'internal-docs/notes.md']);
    fx.git(['commit', '-m', 'main internal note']);
    const mainOneSidedSha = fx.git(['rev-parse', 'HEAD']).trim();
    fx.git(['update-ref', 'refs/remotes/origin/main', mainOneSidedSha]);
    fx.git(['merge', '--no-ff', '--no-edit', 'feat']);
    const mergeOneSidedSha = fx.git(['rev-parse', 'HEAD']).trim();

    fx.resetMarkers();
    rmSync(stampPath, { force: true });
    const mergeOneSidedProc = await fx.runCmdAsync('bash', ['bin/check']);
    assert.equal(mergeOneSidedProc.status, 0, mergeOneSidedProc.stderr + mergeOneSidedProc.stdout);
    assert.match(mergeOneSidedProc.stdout, /mode=select/);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 0);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), mergeOneSidedSha);
    assert.equal(fx.runPrePush(mergeOneSidedSha).status, 0);

    // 2-sided non-internal merge escalates to FULL and stamps merged HEAD
    fx.git(['update-ref', 'refs/remotes/origin/main', mergeOneSidedSha]);
    fx.git(['checkout', '-b', 'feat-two']);
    writeFile(dir, 'AGENTS.md', '# Agents v3\n');
    fx.git(['add', 'AGENTS.md']);
    fx.git(['commit', '-m', 'agents v3']);

    fx.git(['checkout', 'main']);
    writeFile(dir, 'README.md', '# Updated README\n');
    fx.git(['add', 'README.md']);
    fx.git(['commit', '-m', 'readme update']);
    const mainTwoSidedSha = fx.git(['rev-parse', 'HEAD']).trim();
    fx.git(['update-ref', 'refs/remotes/origin/main', mainTwoSidedSha]);
    fx.git(['merge', '--no-ff', '--no-edit', 'feat-two']);
    const mergeTwoSidedSha = fx.git(['rev-parse', 'HEAD']).trim();

    fx.resetMarkers();
    rmSync(stampPath, { force: true });
    const mergeTwoSidedProc = await fx.runCmdAsync('bash', ['bin/check']);
    assert.equal(mergeTwoSidedProc.status, 0, mergeTwoSidedProc.stderr + mergeTwoSidedProc.stdout);
    assert.match(mergeTwoSidedProc.stdout, /mode=full/);
    assert.match(mergeTwoSidedProc.stdout, /Both merge sides modified non-internal paths/);
    assert.equal(fx.countLines(fx.tier1Marker), 1);
    assert.equal(fx.countLines(fx.tier2Marker), 1);
    assert.equal(readFileSync(stampPath, 'utf8').trim(), mergeTwoSidedSha);
    assert.equal(fx.runPrePush(mergeTwoSidedSha).status, 0);
  } finally {
    fx.cleanup();
  }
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
  assert.deepEqual(gd39.tier2, ['tests/theme/theme-live.e2e.test.js']);
  assert.deepEqual(gd39.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
    'tests/theme/theme-browser.test.js',
  ]);

  // 2. GD-39 replay on simulated 1-sided merge path
  await withTempDirAsync('gutendocs-gd39-merge-', async (dir) => {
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
    assert.deepEqual(mergedSel.tier2, ['tests/theme/theme-live.e2e.test.js']);
    assert.deepEqual(mergedSel.tier3, [
      'tests/blocks/editor-blocks-browser.test.js',
      'tests/blocks/code-copy-browser.test.js',
      'tests/theme/theme-browser.test.js',
    ]);
  });

  // 3. Public-docs non-static content/themes/blocks select no site/code tests
  for (const pdPath of [
    'public-docs/marketing/themes/marketing/style.css',
    'public-docs/docs/themes/gutendocs-docs/style.css',
    'public-docs/docs/themes/gutendocs-docs/theme.json',
    'public-docs/marketing/docs/pages/index.md',
    'public-docs/marketing/docs/pages/about.md',
    'public-docs/docs/docs/pages/getting-started/index.md',
    'public-docs/README.md',
  ]) {
    const r = sel([pdPath]);
    assert.equal(r.mode, 'select', pdPath);
    assert.deepEqual(r.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js'], pdPath);
    assert.deepEqual(r.tier2, [], pdPath);
    assert.deepEqual(r.tier3, [], pdPath);
  }
  // 4. Reader-only block view scripts
  const codeView = sel(['src/blocks/code/view.js']);
  assert.deepEqual(codeView.tier2, []);
  assert.deepEqual(codeView.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);
  assert.ok(!codeView.tier1.includes('tests/wp-bridge/bridge.test.js'));

  const tabsView = sel(['src/blocks/tabs/view.js']);
  assert.deepEqual(tabsView.tier2, []);
  assert.deepEqual(tabsView.tier3, ['tests/blocks/editor-blocks-browser.test.js']);

  // 5. Block styles
  const codeStyle = sel(['src/blocks/code/style.css']);
  assert.deepEqual(codeStyle.tier2, []);
  assert.deepEqual(codeStyle.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);

  const calloutStyle = sel(['src/blocks/callout/style.css']);
  assert.deepEqual(calloutStyle.tier2, []);
  assert.deepEqual(calloutStyle.tier3, ['tests/blocks/editor-blocks-browser.test.js']);

  // 6. Bundled theme changes stay strictly scoped to bundled tests/theme/* and never escalate to FULL
  for (const themePath of [
    'src/theme/style.css',
    'src/theme/theme.json',
    'src/theme/templates/page.html',
    'src/theme/parts/header.html',
    'src/theme/assets/logo.svg',
    'src/theme/extra.php',
  ]) {
    const r = sel([themePath]);
    assert.equal(r.mode, 'select', themePath);
    assert.equal(r.escalated, false, themePath);
    assert.deepEqual(r.tier1, [
      'tests/baseline.test.js',
      'tests/hygiene.test.js',
      'tests/theme/theme.test.js',
    ], themePath);
    assert.deepEqual(r.tier2, ['tests/theme/theme-live.e2e.test.js'], themePath);
    assert.deepEqual(r.tier3, ['tests/theme/theme-browser.test.js'], themePath);
  }
  const withNewThemeTest = sel(
    ['src/theme/style.css'],
    [...realTests, 'tests/theme/mobile-browser.test.js'],
  );
  assert.equal(withNewThemeTest.mode, 'select');
  assert.ok(withNewThemeTest.tier3.includes('tests/theme/mobile-browser.test.js'));

  const noThemeTests = sel(
    ['src/theme/style.css'],
    ['tests/baseline.test.js', 'tests/hygiene.test.js', 'tests/build/e2e.test.js'],
    emptyGraph(),
  );
  assert.equal(noThemeTests.mode, 'select');
  assert.deepEqual(noThemeTests.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js']);
  assert.deepEqual(noThemeTests.tier2, []);
  assert.deepEqual(noThemeTests.tier3, []);

  // 7. Editor-only & mixed edits
  const codeEditor = sel(['src/blocks/code/editor.js']);
  assert.deepEqual(codeEditor.tier2, []);
  assert.deepEqual(codeEditor.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
  ]);

  const mixedViewEditor = sel(['src/blocks/code/view.js', 'src/blocks/code/editor.js']);
  assert.deepEqual(mixedViewEditor.tier2, []);
  assert.deepEqual(mixedViewEditor.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);

  const mixedMarketingEditor = sel([
    'public-docs/marketing/docs/pages/index.md',
    'src/blocks/code/editor.js',
  ]);
  assert.deepEqual(mixedMarketingEditor.tier2, []);
  assert.deepEqual(mixedMarketingEditor.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
  ]);

  // 8. Block metadata, index.js, and unknown/retired block paths
  const codeMeta = sel(['src/blocks/code/block.json']);
  assert.equal(codeMeta.mode, 'select');
  assert.deepEqual(codeMeta.tier2, [
    'tests/build/blocks-theme.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);
  assert.deepEqual(codeMeta.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);

  const calloutMeta = sel(['src/blocks/callout/block.json']);
  assert.deepEqual(calloutMeta.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
  ]);

  const tabsMeta = sel(['src/blocks/tabs/block.json']);
  assert.deepEqual(tabsMeta.tier2, [
    'tests/build/blocks-theme.e2e.test.js',
    'tests/skill/skill-build.e2e.test.js',
  ]);
  assert.deepEqual(tabsMeta.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
  ]);

  const indexSel = sel(['src/blocks/index.js']);
  assert.deepEqual(indexSel.tier3, [
    'tests/playground/site-editor-browser.test.js',
    'tests/playground/core-blocks-browser.test.js',
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/playground/patterns-navigation-browser.test.js',
    'tests/playground/media-library-browser.test.js',
    'tests/playground/page-ordering-browser.test.js',
    'tests/playground/gd29-refresh-handoff-browser.test.js',
    'tests/playground/gd29-admin-network-browser.test.js',
    'tests/playground/gd29-dirty-guards-browser.test.js',
    'tests/blocks/custom-block-browser.e2e.test.js',
    'tests/cli/scaffold-browser.e2e.test.js',
    'tests/blocks/code-copy-browser.test.js',
  ]);

  for (const unknownBlockPath of [
    'src/blocks/unknown.js',
    'src/blocks/render.js',
    'src/blocks/block.schema.json',
    'src/blocks/callout/gutendocs.json',
    'src/blocks/code/sub/extra.js',
    'src/blocks/accordion/view.js',
    'src/blocks/accordion/style.css',
    'src/blocks/accordion/block.json',
  ]) {
    const r = sel([unknownBlockPath]);
    assert.equal(r.mode, 'full', unknownBlockPath);
    assert.equal(r.escalated, true, unknownBlockPath);
  }

  // 9. Shared static/local client runtime (src/build/client.js)
  const clientSel = sel(['src/build/client.js']);
  assert.equal(clientSel.mode, 'select');
  assert.deepEqual(clientSel.tier1, [
    'tests/baseline.test.js',
    'tests/build/unit.test.js',
    'tests/hygiene.test.js',
    'tests/theme/theme.test.js',
  ]);
  assert.deepEqual(clientSel.tier2, ['tests/playground/live-integration.test.js']);
  assert.deepEqual(clientSel.tier3, [
    'tests/playground/core-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
    'tests/theme/theme-browser.test.js',
  ]);

  // 9b. GD-45 local-frontend.php & html-utils.js stay narrow and select local View writer tests
  const localFrontendSel = sel(['src/wp-bridge/includes/local-frontend.php']);
  assert.equal(localFrontendSel.mode, 'select');
  assert.equal(localFrontendSel.escalated, false);
  assert.ok(localFrontendSel.tier1.includes('tests/wp-bridge/bridge.test.js'));
  assert.ok(localFrontendSel.tier2.includes('tests/playground/live-integration.test.js'));
  assert.ok(localFrontendSel.tier3.includes('tests/playground/editor-browser.test.js'));

  const htmlUtilsSel = sel(['src/build/html-utils.js']);
  assert.equal(htmlUtilsSel.mode, 'select');
  assert.ok(htmlUtilsSel.tier2.includes('tests/playground/live-integration.test.js'));
  assert.ok(htmlUtilsSel.tier3.includes('tests/playground/editor-browser.test.js'));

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
  assert.deepEqual(renameSel.tier2, ['tests/theme/theme-live.e2e.test.js']);
  assert.deepEqual(renameSel.tier3, [
    'tests/blocks/editor-blocks-browser.test.js',
    'tests/playground/editor-browser.test.js',
    'tests/blocks/code-copy-browser.test.js',
    'tests/theme/theme-browser.test.js',
  ]);
  const badRenameParsed = parseGitNameStatusZ(
    ['R100', 'src/blocks/code/view.js', 'src/blocks/code/unexpected.js', ''].join('\0'),
  );
  assert.equal(sel(badRenameParsed).mode, 'full');
});

test('selectTests classifies tests/installer as Tier 1 and routes installer paths accurately', () => {
  const installerTests = [
    'tests/installer/delivery.test.js',
    'tests/installer/install-ps1.test.js',
    'tests/installer/install-sh.test.js',
  ];
  const classified = classifyTests(POST_SPLIT_TESTS);
  for (const t of installerTests) {
    assert.ok(classified.tier1.includes(t), `${t} must classify as Tier 1`);
    assert.equal(classified.tier2.includes(t), false);
    assert.equal(classified.tier3.includes(t), false);
  }

  const g = emptyGraph();
  const sel = (files, allTests = POST_SPLIT_TESTS) =>
    selectTests({ mode: 'select', changedFiles: files, allTests, importGraph: g });

  for (const t of installerTests) {
    const r = sel([t]);
    assert.equal(r.mode, 'select', t);
    const expectedT1 =
      t === 'tests/installer/delivery.test.js' || t === 'tests/installer/install-sh.test.js'
        ? [t, 'tests/baseline.test.js', 'tests/hygiene.test.js']
        : ['tests/baseline.test.js', 'tests/hygiene.test.js', t];
    assert.deepEqual(r.tier1, expectedT1, t);
    assert.deepEqual(r.tier2, [], t);
    assert.deepEqual(r.tier3, [], t);
  }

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
        'tests/installer/install-sh.test.js',
        'tests/installer/delivery.test.js',
        'tests/cli/distribution.test.js',
        'tests/baseline.test.js',
        'tests/hygiene.test.js',
        'tests/installer/install-ps1.test.js',
      ],
      p,
    );
    assert.deepEqual(r.tier2, [], p);
    assert.deepEqual(r.tier3, [], p);
  }

  for (const nonRuntimePath of [
    '.github/workflows/verify-windows-install.yml',
    '.github/workflows/other.yml',
    '.github/CODEOWNERS',
    'bin/mac',
    'LICENCE',
    'LICENSE',
  ]) {
    const nr = sel([nonRuntimePath]);
    assert.equal(nr.mode, 'select', nonRuntimePath);
    assert.deepEqual(nr.tier1, ['tests/baseline.test.js', 'tests/hygiene.test.js'], nonRuntimePath);
    assert.deepEqual(nr.tier2, [], nonRuntimePath);
    assert.deepEqual(nr.tier3, [], nonRuntimePath);
  }
  for (const infra of [
    'bin/merge',
    'bin/sync-public',
    'package.json',
    'package-lock.json',
  ]) {
    assert.equal(sel([infra]).mode, 'full', infra);
  }
});
