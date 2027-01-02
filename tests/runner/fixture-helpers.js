import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const RUNNER_RUNTIME_FILES = Object.freeze([
  'bin/check',
  'bin/merge',
  'bin/deploy',
  'bin/sync-public',
  '.githooks/pre-push',
  'tests/runner/select-tests.js',
  'tests/runner/run-tests.js',
  'tests/runner/run-store.js',
  'tests/runner/check-cache.js',
  'tests/runner/file-cache.js',
  'tests/runner/case-reporter.mjs',
  'tests/runner/case-filter.mjs',
]);

const EXECUTABLE_RUNTIME_FILES = new Set([
  'bin/check',
  'bin/merge',
  'bin/deploy',
  'bin/sync-public',
  '.githooks/pre-push',
]);

export const hasInternalBinScripts = [
  'bin/check',
  'bin/merge',
  'bin/deploy',
  'bin/sync-public',
  '.githooks/pre-push',
].every((rel) => existsSync(path.join(REPO_ROOT, rel)));

/**
 * Run async work over `items` with bounded concurrency while preserving result ordering.
 * Stops dispatching new items on the first rejection and waits for in-flight workers to settle.
 */
export async function runPool(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length);
  const results = new Array(items.length);
  let nextIdx = 0;
  let hasError = false;
  let firstError = null;

  const worker = async () => {
    while (!hasError) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        break;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (hasError) throw firstError;
  return results;
}

/**
 * Track temporary directories so callers can clean up promptly and on process exit.
 */
export function createTempDirRegistry() {
  const dirs = new Set();

  const cleanup = (dir) => {
    if (!dir) return;
    dirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  };

  const cleanupAll = () => {
    for (const dir of [...dirs]) {
      cleanup(dir);
    }
  };

  const register = (dir) => {
    dirs.add(dir);
    return dir;
  };

  const withTempDir = async (prefix, fn) => {
    const dir = register(mkdtempSync(path.join(os.tmpdir(), prefix)));
    try {
      return await fn(dir);
    } finally {
      cleanup(dir);
    }
  };

  return { register, cleanup, cleanupAll, withTempDir };
}

const globalRegistry = createTempDirRegistry();
process.on('exit', () => {
  globalRegistry.cleanupAll();
});

export function withTempDirAsync(prefix, fn) {
  return globalRegistry.withTempDir(prefix, fn);
}

export function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

export function offlineGitEnv(extra = {}) {
  const env = { ...process.env };
  delete env.GUTENDOCS_CHECK_CACHE_DIR;
  delete env.GUTENDOCS_CHECK_FORCE;
  delete env.GUTENDOCS_CHECK_MODE;
  delete env.GUTENDOCS_TEST_CONCURRENCY;
  delete env.GUTENDOCS_TIER1_CONCURRENCY;
  delete env.GUTENDOCS_TIER2_CONCURRENCY;
  delete env.GUTENDOCS_TIER3_CONCURRENCY;
  delete env.GUTENDOCS_HEAVY_CONCURRENCY;
  delete env.GUTENDOCS_DISABLE_WP_BASELINE;
  delete env.GUTENDOCS_CHROME_PATH;
  delete env.GUTENDOCS_RUN_STORE_DIR;
  delete env.GUTENDOCS_SKIP_LIVE_PLAYGROUND;
  delete env.GUTENDOCS_SKIP_BROWSER_TESTS;
  delete env.GUTENDOCS_DISABLE_FILE_CACHE;
  delete env.GUTENDOCS_TEST_RESOLVED_LATEST_WP;
  delete env.GUTENDOCS_SHARED_CHROME_WS;
  delete env.NODE_OPTIONS;
  delete env.SSH_AUTH_SOCK;
  delete env.SSH_AGENT_PID;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: '/bin/false',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...extra,
  };
}

export function copyRunnerFiles(repoDir, files = RUNNER_RUNTIME_FILES) {
  for (const rel of files) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(repoDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    if (EXECUTABLE_RUNTIME_FILES.has(rel)) {
      chmodSync(dst, 0o755);
    }
  }
}

export function seedNodeModulesStamp(dir) {
  writeFile(dir, 'node_modules/.package-lock.json', '{}\n');
}

export function runCmdAsync(cmd, args, { cwd, env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ status: code, signal, stdout, stderr });
    });
    if (input !== undefined && input !== null) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function countMarkerLines(filePath) {
  if (!existsSync(filePath)) return 0;
  return readFileSync(filePath, 'utf8').split('\n').filter(Boolean).length;
}

function runGit(cwd, args, env = offlineGitEnv()) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runPrePushSync(cwd, sha, env = offlineGitEnv()) {
  return spawnSync('bash', ['.githooks/pre-push'], {
    cwd,
    env,
    input: `refs/heads/main ${sha} refs/heads/main 0000000000000000000000000000000000000000\n`,
    encoding: 'utf8',
  });
}

const templatePromises = new Map();

async function buildTemplateVariant({ withDeploySites = false, preChecked = false } = {}) {
  const key = `${withDeploySites ? 'deploy' : 'base'}:${preChecked ? 'checked' : 'raw'}`;
  if (templatePromises.has(key)) {
    return templatePromises.get(key);
  }

  const promise = (async () => {
    const parent = globalRegistry.register(mkdtempSync(path.join(os.tmpdir(), 'gd-fx-tpl-')));
    const repoDir = path.join(parent, 'repo');
    const originDir = path.join(parent, 'origin.git');
    const publicDir = path.join(parent, 'public.git');
    const markerDir = path.join(parent, 'markers');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(markerDir, { recursive: true });

    const env = offlineGitEnv({ GD_FX_MARKERS_DIR: markerDir });

    runGit(repoDir, ['init', '-b', 'main'], env);
    runGit(parent, ['init', '--bare', '-b', 'main', originDir], env);
    runGit(parent, ['init', '--bare', '-b', 'main', publicDir], env);
    runGit(repoDir, ['remote', 'add', 'origin', '../origin.git'], env);
    runGit(repoDir, ['remote', 'add', 'public', '../public.git'], env);
    if (preChecked) {
      runGit(repoDir, ['config', 'core.hooksPath', '.githooks'], env);
    }

    writeFile(repoDir, 'README.md', '# Fixture\n');
    writeFile(
      repoDir,
      'LICENSE',
      'MIT License\n\nCopyright (c) 2027 Stefanie Hetjens\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n',
    );
    writeFile(repoDir, 'AGENTS.md', '# Agents\n');
    symlinkSync('AGENTS.md', path.join(repoDir, 'CLAUDE.md'));
    writeFile(repoDir, 'paseo.json', '{}\n');
    writeFile(repoDir, '.paseo-factory/config.json', '{}\n');
    writeFile(repoDir, 'internal-docs/notes.md', 'initial\n');
    writeFile(repoDir, 'src/wp-bridge/gutendocs-bridge.php', '<?php\n');
    writeFile(repoDir, 'src/content/sample.js', 'export const v = 1;\n');
    writeFile(
      repoDir,
      'skills/gutendocs/SKILL.md',
      '---\nname: gutendocs\ndescription: Fixture skill.\n---\n',
    );
    writeFile(
      repoDir,
      'src/cli/index.js',
      `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const markersDir = process.env.GD_FX_MARKERS_DIR;
if (markersDir) {
  appendFileSync(path.join(markersDir, 'cli.log'), JSON.stringify({ cwd: process.cwd(), args }) + '\\n');
}
if (args[0] === 'build') {
  const distDir = path.join(process.cwd(), 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(path.join(distDir, 'index.html'), '<html></html>\\n', 'utf8');
}
`,
    );
    chmodSync(path.join(repoDir, 'src/cli/index.js'), 0o755);

    const pkg = {
      name: '@presswow/gutendocs',
      version: '0.0.0',
      type: 'module',
      license: 'MIT',
      publishConfig: { access: 'public' },
      engines: { node: '>=24.18.0', npm: '>=11.16.0' },
      bin: { gutendocs: 'src/cli/index.js' },
      files: ['src/', 'skills/', 'LICENSE', 'README.md'],
      scripts: { test: 'node tests/runner/run-tests.js --full' },
    };
    writeFile(repoDir, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    writeFile(
      repoDir,
      'package-lock.json',
      `${JSON.stringify(
        {
          name: pkg.name,
          version: pkg.version,
          lockfileVersion: 3,
          packages: { '': { name: pkg.name, version: pkg.version, license: pkg.license, engines: pkg.engines } },
        },
        null,
        2,
      )}\n`,
    );
    writeFile(repoDir, '.gitignore', 'node_modules/\ndist/\n.gutendocs/\n');

    writeFile(
      repoDir,
      'tests/baseline.test.js',
      `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('tier1', () => {
  const markersDir = process.env.GD_FX_MARKERS_DIR;
  if (markersDir) {
    appendFileSync(path.join(markersDir, 'tier1.log'), 'ran\\n');
  }
  mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
  writeFileSync(path.join(process.cwd(), 'dist', 'ignored-test-artifact.txt'), 'ok\\n');
  if (markersDir && existsSync(path.join(markersDir, 'mutate-during-test'))) {
    writeFileSync(path.join(process.cwd(), 'mutated-mid-run.tmp'), 'changed\\n');
  }
  if (markersDir && existsSync(path.join(markersDir, 'fail-t1'))) {
    throw new Error('tier1 failed intentionally');
  }
});
`,
    );
    writeFile(
      repoDir,
      'tests/build/e2e.test.js',
      `import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
test('tier2', () => {
  const markersDir = process.env.GD_FX_MARKERS_DIR;
  if (markersDir) {
    appendFileSync(path.join(markersDir, 'tier2.log'), 'ran\\n');
  }
  if (markersDir && existsSync(path.join(markersDir, 'fail-t2'))) {
    throw new Error('tier2 failed intentionally');
  }
});
`,
    );

    if (withDeploySites) {
      writeFile(
        repoDir,
        'public-docs/marketing/gutendocs.json',
        JSON.stringify({ version: 1, siteTitle: 'Mkt', staticFiles: [] }),
      );
      writeFile(
        repoDir,
        'public-docs/docs/gutendocs.json',
        JSON.stringify({ version: 1, siteTitle: 'Docs' }),
      );
      writeFile(
        repoDir,
        'tests/installer/static-delivery.js',
        `import path from 'node:path';
export async function verifyStaticDeliveryGuard({ marketingRoot, docsRoot }) {
  return {
    skipped: true,
    staticFiles: [],
    marketingFileCount: 1,
    docsFileCount: 1,
    marketingOutputDir: path.join(marketingRoot, 'dist'),
    docsOutputDir: path.join(docsRoot, 'dist'),
  };
}
`,
      );
      writeFile(
        parent,
        'bin/rsync',
        `#!/usr/bin/env bash
if [[ -n "\${GD_FX_MARKERS_DIR:-}" ]]; then
  printf '%s\\n' "$*" >> "\${GD_FX_MARKERS_DIR}/rsync.log"
fi
exit 0
`,
      );
      chmodSync(path.join(parent, 'bin/rsync'), 0o755);
    }

    copyRunnerFiles(repoDir);
    seedNodeModulesStamp(repoDir);
    runGit(repoDir, ['add', '.'], env);
    runGit(repoDir, ['commit', '-m', 'init'], env);

    if (preChecked) {
      const initCheck = await runCmdAsync('bash', ['bin/check'], { cwd: repoDir, env });
      assert.equal(initCheck.status, 0, initCheck.stderr + initCheck.stdout);
      assert.equal(
        countMarkerLines(path.join(markerDir, 'tier1.log')),
        1,
        'template initial check must execute Tier 1',
      );
      assert.equal(
        countMarkerLines(path.join(markerDir, 'tier2.log')),
        1,
        'template initial check without base must fall back to full and execute Tier 2',
      );
      rmSync(markerDir, { recursive: true, force: true });
      mkdirSync(markerDir, { recursive: true });
    }

    runGit(repoDir, ['push', '-u', 'origin', 'main'], env);
    if (!preChecked) {
      runGit(repoDir, ['config', 'core.hooksPath', '.githooks'], env);
    }
    return parent;
  })();

  const wrapped = promise.catch((err) => {
    templatePromises.delete(key);
    throw err;
  });
  templatePromises.set(key, wrapped);
  return wrapped;
}

/**
 * Clone a per-process cached fixture repository with relative bare remotes (`../origin.git`,
 * `../public.git`), env-driven markers (`GD_FX_MARKERS_DIR`), and all runner runtime files.
 */
export async function cloneFixtureRepo({
  withDeploySites = false,
  preChecked = false,
  envExtra = {},
  prefix = 'gd-fx-',
} = {}) {
  const templateParent = await buildTemplateVariant({ withDeploySites, preChecked });
  const parent = globalRegistry.register(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cpSync(templateParent, parent, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
  });

  const repoDir = path.join(parent, 'repo');
  const originDir = path.join(parent, 'origin.git');
  const publicDir = path.join(parent, 'public.git');
  const cacheDir = path.join(repoDir, '.git', 'gutendocs-check-cache');
  const markerDir = path.join(parent, 'markers');
  mkdirSync(markerDir, { recursive: true });
  seedNodeModulesStamp(repoDir);

  const tier1Marker = path.join(markerDir, 'tier1.log');
  const tier2Marker = path.join(markerDir, 'tier2.log');
  const failTier1Flag = path.join(markerDir, 'fail-t1');
  const failTier2Flag = path.join(markerDir, 'fail-t2');
  const mutateDuringTestFlag = path.join(markerDir, 'mutate-during-test');
  const cliLog = path.join(markerDir, 'cli.log');

  const stubBinDir = path.join(parent, 'bin');
  const basePath = process.env.PATH || '/usr/bin:/bin';
  const env = offlineGitEnv({
    GD_FX_MARKERS_DIR: markerDir,
    ...(existsSync(stubBinDir) ? { PATH: `${stubBinDir}:${basePath}` } : {}),
    ...envExtra,
  });

  const resetMarkers = () => {
    rmSync(tier1Marker, { force: true });
    rmSync(tier2Marker, { force: true });
    rmSync(cliLog, { force: true });
  };

  return {
    parent,
    repoDir,
    originDir,
    publicDir,
    cacheDir,
    markerDir,
    tier1Marker,
    tier2Marker,
    failTier1Flag,
    failTier2Flag,
    mutateDuringTestFlag,
    cliLog,
    env,
    git: (args, overrideEnv = env, cwd = repoDir) => runGit(cwd, args, overrideEnv),
    runPrePush: (sha, overrideEnv = env, cwd = repoDir) => runPrePushSync(cwd, sha, overrideEnv),
    runCmdAsync: (cmd, args, opts = {}) =>
      runCmdAsync(cmd, args, {
        cwd: repoDir,
        env,
        ...opts,
      }),
    countLines: countMarkerLines,
    resetMarkers,
    cleanup: () => globalRegistry.cleanup(parent),
  };
}
