import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AssetPipeline } from '../../src/build/assets.js';
import { writeRedirectStubs } from '../../src/build/redirects.js';
import { atomicSwapWithManifest, createStagingDirectory } from '../../src/build/staging.js';
import { validateStaticFileCollisions, writeStaticFiles } from '../../src/build/static-files.js';
import { loadConfig, resolveStaticFiles, validateStaticFilesList } from '../../src/config/index.js';
import { runProjectCheck } from '../../src/content/check.js';
import {
  buildContentGraph,
  diagnoseRenderedLinks,
  validateContentGraph,
} from '../../src/content/graph.js';
import { resolveDeployTarget } from '../../src/deploy/index.js';
import {
  BUILD_MANIFEST_RELATIVE_PATH,
  createBuildManifest,
  verifyBuildManifest,
  writeDeployState,
} from '../../src/deploy/manifest.js';
import {
  DEFAULT_PROTECTED_INSTALLER_FILES,
  EXPECTED_INSTALLER_CACHE_CONTROL,
  EXPECTED_INSTALLER_CONTENT_TYPE,
  EXPECTED_INSTALLER_XCTO,
  buildDefaultNegativeProbePaths,
  probeSiteStaticInstallers,
  probeStaticAbsence,
  probeStaticEndpoints,
  validateDeletePlan,
  validateStaticScriptBytes,
  verifyDeployDeleteSafety,
  verifyStaticDeliveryGuard,
} from '../../src/deploy/static-delivery.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_DIR = path.join(REPO_ROOT, 'bin');
const SYNC_SCRIPT = path.join(BIN_DIR, 'sync-public');
const CHECK_SCRIPT = path.join(BIN_DIR, 'check');
const DEPLOY_SCRIPT = path.join(BIN_DIR, 'deploy');
const MAC_SCRIPT = path.join(BIN_DIR, 'mac');
const WORKFLOW_REL = '.github/workflows/verify-windows-install.yml';
// Standalone PressWOW/gutendocs exports omit bin/ entirely; partial bin/ inside an internal repo must fail.
const HAS_BIN_DIR = existsSync(BIN_DIR);
const HAS_GIT = existsSync(path.join(REPO_ROOT, '.git'));
const EXPECTED_ROOT_GITATTRIBUTES = 'src/cli/public-revision.txt export-subst\n';
const EXPECTED_PUBLIC_REVISION = '$Format:%H$\n';
const EXPECTED_STATIC_GITATTRIBUTES = 'install.sh text eol=lf\ninstall.ps1 text eol=lf\n';

const SAMPLE_SH = Buffer.from(
  '#!/usr/bin/env bash\n{ main() { printf "ok\\n"; }; main "$@"; }\n',
  'utf8',
);
const SAMPLE_PS1 = Buffer.from(
  '& { function Main { Write-Output "ok" }; Main }\n',
  'utf8',
);
const PLAYGROUND_IMPORT_RE =
  /(?:^|[^A-Za-z0-9_])(?:(?:import|export)(?:\s+[^;'"]*from)?\s*|require\s*\(\s*|createRequire\s*\([^)]*\)\s*\(\s*|import\s*\(\s*)['"][^'"]*@wp-playground\//;
const PHP_EXT_RE = /\.(?:php\d?|phtml|phar)$/i;

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function offlineGitEnv(extra = {}) {
  const env = { ...process.env };
  delete env.SSH_AUTH_SOCK;
  delete env.SSH_AGENT_PID;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: '/bin/false',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Test Committer',
    GIT_COMMITTER_EMAIL: 'committer@example.invalid',
    ...extra,
  };
}

function walkTree(rootDir) {
  const files = [];
  const symlinks = [];
  const special = [];
  function visit(absDir, relPrefix) {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir)) {
      const full = path.join(absDir, entry);
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        symlinks.push(rel);
      } else if (stat.isDirectory()) {
        visit(full, rel);
      } else if (stat.isFile()) {
        files.push(rel);
      } else {
        special.push(rel);
      }
    }
  }
  visit(rootDir, '');
  return { files: files.sort(), symlinks: symlinks.sort(), special: special.sort() };
}

function stripJsCommentsPreserveStrings(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function writeProjectConfig(projectRoot, cfg) {
  mkdirSync(projectRoot, { recursive: true });
  const configPath = path.join(projectRoot, 'gutendocs.json');
  writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return configPath;
}

function createNodePassthroughShim(workDir, { simulateBuild = false } = {}) {
  const binDir = path.join(workDir, 'shim-bin');
  const logFile = path.join(workDir, 'node-shim.jsonl');
  const shimPath = path.join(binDir, 'node');
  const buildHelper = path.join(workDir, 'shim-build.mjs');
  mkdirSync(binDir, { recursive: true });
  if (simulateBuild) {
    writeFileSync(
      buildHelper,
      `import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBuildManifest } from ${JSON.stringify(path.join(REPO_ROOT, 'src', 'deploy', 'manifest.js'))};
const cwd = process.cwd();
const cfg = JSON.parse(readFileSync(path.join(cwd, 'gutendocs.json'), 'utf8'));
const distDir = path.join(cwd, cfg.paths?.output || 'dist');
mkdirSync(distDir, { recursive: true });
writeFileSync(path.join(distDir, 'index.html'), '<html></html>\\n', 'utf8');
for (const name of cfg.staticFiles || []) {
  const src = path.join(cwd, 'static', name);
  if (existsSync(src)) cpSync(src, path.join(distDir, name));
}
await createBuildManifest({ projectRoot: cwd, outputDir: distDir });
`,
      'utf8',
    );
  }
  writeFileSync(
    shimPath,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--input-type=module" ]]; then
    exec "$REAL_NODE" "$@"
fi
if [[ $# -gt 0 ]]; then
    printf '%s\\0' "$PWD" "$#" "$@" >> "$SHIM_LOG"
else
    printf '%s\\0' "$PWD" "0" >> "$SHIM_LOG"
fi
if [[ "\${SIMULATE_BUILD:-0}" == "1" && "\${2:-}" == "build" ]]; then
    exec "$REAL_NODE" "$BUILD_HELPER"
fi
`,
    'utf8',
  );
  chmodSync(shimPath, 0o755);
  return {
    env(extra = {}) {
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ''}`,
        REAL_NODE: process.execPath,
        SHIM_LOG: logFile,
        SIMULATE_BUILD: simulateBuild ? '1' : '0',
        BUILD_HELPER: buildHelper,
        ...extra,
      };
      delete env.DISPLAY;
      delete env.WAYLAND_DISPLAY;
      return env;
    },
    readCalls() {
      if (!existsSync(logFile)) return [];
      const raw = readFileSync(logFile, 'utf8');
      if (!raw) return [];
      const parts = raw.split('\0');
      if (parts.length > 0 && parts[parts.length - 1] === '') {
        parts.pop();
      }
      const calls = [];
      let i = 0;
      while (i < parts.length) {
        if (i + 2 > parts.length) {
          throw new Error(`Truncated shim log record at field ${i} of ${parts.length}`);
        }
        const cwd = parts[i++];
        const argc = Number(parts[i++]);
        if (!Number.isInteger(argc) || argc < 0 || i + argc > parts.length) {
          throw new Error(`Invalid shim log argc=${argc} at field ${i - 1} of ${parts.length}`);
        }
        const args = parts.slice(i, i + argc);
        i += argc;
        calls.push({ cwd, args });
      }
      return calls;
    },
    resetLog() {
      rmSync(logFile, { force: true });
    },
  };
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function runCommandAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function createStaticInstallerHandler(filesByPath, overrides = {}, methodLog = null) {
  return (req, res) => {
    if (methodLog) methodLog.push({ method: req.method, url: req.url });
    const pathname = (req.url || '/').split('?')[0];
    if (Object.prototype.hasOwnProperty.call(overrides, pathname)) {
      const spec = overrides[pathname];
      res.writeHead(spec.status, spec.headers ?? {});
      res.end(spec.body ?? '');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(filesByPath, pathname)) {
      const body = filesByPath[pathname];
      res.writeHead(200, {
        'content-type': EXPECTED_INSTALLER_CONTENT_TYPE,
        'x-content-type-options': EXPECTED_INSTALLER_XCTO,
        'cache-control': EXPECTED_INSTALLER_CACHE_CONTROL,
        'content-length': String(body.length),
      });
      res.end(body);
      return;
    }
    res.writeHead(404, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end('Not Found');
  };
}

function createMinimalCheckRepo(repoDir) {
  mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
  mkdirSync(path.join(repoDir, '.githooks'), { recursive: true });
  mkdirSync(path.join(repoDir, '.paseo'), { recursive: true });
  mkdirSync(path.join(repoDir, 'src', 'cli'), { recursive: true });
  mkdirSync(path.join(repoDir, 'src', 'wp-bridge'), { recursive: true });
  mkdirSync(path.join(repoDir, 'skills', 'gutendocs'), { recursive: true });

  copyFileSync(CHECK_SCRIPT, path.join(repoDir, 'bin', 'check'));
  chmodSync(path.join(repoDir, 'bin', 'check'), 0o755);
  copyFileSync(SYNC_SCRIPT, path.join(repoDir, 'bin', 'sync-public'));
  chmodSync(path.join(repoDir, 'bin', 'sync-public'), 0o755);

  writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Agents\n', 'utf8');
  symlinkSync('AGENTS.md', path.join(repoDir, 'CLAUDE.md'));
  writeFileSync(path.join(repoDir, 'paseo.json'), '{}\n', 'utf8');
  writeFileSync(path.join(repoDir, '.paseo', 'engineers.json'), '{}\n', 'utf8');
  writeFileSync(path.join(repoDir, 'LICENSE'), 'Business Source License 1.1\n', 'utf8');
  writeFileSync(
    path.join(repoDir, 'src', 'wp-bridge', 'LICENSE'),
    'GNU GENERAL PUBLIC LICENSE\nVersion 2, June 1991\neither version 2 of the License, or (at your option) any later version.\n',
    'utf8',
  );
  writeFileSync(path.join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  writeFileSync(path.join(repoDir, 'skills', 'gutendocs', 'SKILL.md'), '# Skill\n', 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'cli', 'index.js'), '#!/usr/bin/env node\n', 'utf8');
  chmodSync(path.join(repoDir, 'src', 'cli', 'index.js'), 0o755);
  writeFileSync(
    path.join(repoDir, 'package.json'),
    `${JSON.stringify({ name: '@presswow/gutendocs', version: '0.0.0', bin: { gutendocs: 'src/cli/index.js' }, files: ['src/', 'skills/', 'LICENSE', 'README.md'] }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(path.join(repoDir, 'package-lock.json'), '{}\n', 'utf8');
}

function readCommitted(relPath) {
  if (HAS_GIT) {
    return execFileSync('git', ['-C', REPO_ROOT, 'show', `HEAD:${relPath}`], {
      env: offlineGitEnv(),
    });
  }
  return readFileSync(path.join(REPO_ROOT, ...relPath.split('/')));
}

function assertGpl2OrLater(text, label) {
  assert.match(text, /GNU GENERAL PUBLIC LICENSE/, `${label}: missing GPL header`);
  assert.match(text, /Version 2/, `${label}: missing GPL version 2`);
  assert.match(
    text,
    /either version 2 of the License, or\s*\(at your option\) any later version/i,
    `${label}: missing GPL-2.0-or-later grant`,
  );
}

function assertNoForbiddenStaticFiles(tree, label) {
  assert.deepEqual(tree.symlinks, [], `${label}: symlinks are forbidden in export`);
  assert.deepEqual(tree.special, [], `${label}: special non-regular files are forbidden in export`);
}

function seedGuardFixtures(tmp) {
  const marketingRoot = path.join(tmp, 'marketing');
  const docsRoot = path.join(tmp, 'docs');
  mkdirSync(path.join(marketingRoot, 'static'), { recursive: true });
  mkdirSync(path.join(marketingRoot, 'dist'), { recursive: true });
  mkdirSync(path.join(docsRoot, 'dist'), { recursive: true });

  const baseMarketingCfg = {
    version: 1,
    title: 'Marketing',
    siteUrl: 'https://gutendocs.com/',
    staticFiles: ['install.sh', 'install.ps1'],
    deploy: {
      live: {
        plugin: 'rsync',
        options: { host: 'example.invalid', path: '~/public_html/gutendocs.com' },
      },
    },
  };
  const baseDocsCfg = {
    version: 1,
    title: 'Docs',
    siteUrl: 'https://docs.gutendocs.com/',
    deploy: {
      live: {
        plugin: 'rsync',
        options: { host: 'example.invalid', path: '~/public_html/docs.gutendocs.com' },
      },
    },
  };

  writeProjectConfig(marketingRoot, baseMarketingCfg);
  writeProjectConfig(docsRoot, baseDocsCfg);
  writeFileSync(path.join(marketingRoot, 'static', 'install.sh'), SAMPLE_SH);
  writeFileSync(path.join(marketingRoot, 'static', 'install.ps1'), SAMPLE_PS1);
  writeFileSync(path.join(marketingRoot, 'dist', 'index.html'), '<html></html>\n', 'utf8');
  writeFileSync(path.join(marketingRoot, 'dist', 'install.sh'), SAMPLE_SH);
  writeFileSync(path.join(marketingRoot, 'dist', 'install.ps1'), SAMPLE_PS1);
  writeFileSync(path.join(docsRoot, 'dist', 'index.html'), '<html></html>\n', 'utf8');
  return { marketingRoot, docsRoot, baseMarketingCfg, baseDocsCfg };
}

// Group 1: staticFiles config validation, disk resolution, and build integration

test('staticFiles defaults to empty array and accepts valid flat basenames', async () => {
  await withTempDir('gd-static-cfg-', async (tmp) => {
    const defaultProj = path.join(tmp, 'default');
    writeProjectConfig(defaultProj, { version: 1, title: 'Default' });
    assert.deepEqual(loadConfig(defaultProj).staticFiles, []);

    const validProj = path.join(tmp, 'valid');
    writeProjectConfig(validProj, {
      version: 1,
      title: 'Valid',
      staticFiles: ['install.sh', 'install.ps1'],
    });
    assert.deepEqual(loadConfig(validProj).staticFiles, ['install.sh', 'install.ps1']);
  });
});

test('validateStaticFilesList and loadConfig reject invalid, reserved, forbidden, duplicate, and overlapping staticFiles', async (t) => {
  await t.test('rejects non-array, non-string, invalid, reserved, forbidden, and duplicate names', () => {
    assert.throws(() => validateStaticFilesList('install.sh'), /expected an array/i);
    assert.throws(() => validateStaticFilesList({}), /expected an array/i);
    assert.throws(() => validateStaticFilesList([123]), /portable filename/i);
    assert.throws(() => validateStaticFilesList([null]), /portable filename/i);

    const invalidEntries = [
      ['', /portable filename/i],
      [' install.sh', /portable filename/i],
      ['install.sh ', /portable filename/i],
      ['install\n.sh', /portable filename/i],
      ['install\0.sh', /portable filename/i],
      ['sub/install.sh', /path separators/i],
      ['sub\\install.sh', /path separators/i],
      ['../install.sh', /path separators/i],
      ['/install.sh', /path separators/i],
      ['C:install.sh', /path separators/i],
      ['.', /dotfiles and dot segments/i],
      ['..', /dotfiles and dot segments/i],
      ['.gitattributes', /dotfiles and dot segments/i],
      ['.htaccess', /dotfiles and dot segments/i],
      ['.env', /dotfiles and dot segments/i],
      ['.env.local', /dotfiles and dot segments/i],
      ['.hidden', /dotfiles and dot segments/i],
      ['my script.sh', /portable ASCII basename/i],
      ['install.', /portable ASCII basename/i],
      ['CON.txt', /reserved Windows device name/i],
      ['NUL', /reserved Windows device name/i],
      ['PRN.sh', /reserved Windows device name/i],
      ['COM1', /reserved Windows device name/i],
      ['LPT1.txt', /reserved Windows device name/i],
      ['AUX.sh', /reserved Windows device name/i],
      ['index.html', /reserved Gutendocs output name/i],
      ['INDEX.HTML', /reserved Gutendocs output name/i],
      ['404.html', /reserved Gutendocs output name/i],
      ['sitemap.xml', /reserved Gutendocs output name/i],
      ['robots.txt', /reserved Gutendocs output name/i],
      ['feed.xml', /reserved Gutendocs output name/i],
      ['assets', /reserved Gutendocs output name/i],
      ['pagefind', /reserved Gutendocs output name/i],
      ['guide.md', /Markdown/i],
      ['hook.php', /PHP/i],
      ['secret.pem', /secret\/key/i],
      ['cert.key', /secret\/key/i],
      ['store.p12', /secret\/key/i],
      ['store.pfx', /secret\/key/i],
      ['llms.txt', /forbidden file/i],
      ['llms-full.txt', /forbidden file/i],
      ['bridge-config.json', /forbidden file/i],
      ['blueprint.json', /forbidden file/i],
      ['id_rsa', /forbidden file/i],
      ['id_ed25519', /forbidden file/i],
      ['id_ecdsa', /forbidden file/i],
    ];

    for (const [entry, pattern] of invalidEntries) {
      assert.throws(
        () => validateStaticFilesList([entry]),
        pattern,
        `expected rejection for staticFiles entry ${JSON.stringify(entry)}`,
      );
    }

    assert.throws(
      () => validateStaticFilesList(['install.sh', 'install.sh']),
      /case-insensitive collision/i,
    );
    assert.throws(
      () => validateStaticFilesList(['install.sh', 'Install.sh']),
      /case-insensitive collision/i,
    );
  });

  await t.test('rejects paths.output overlapping static/ (direct, nested, root, case-variant, symlinked)', async () => {
    await withTempDir('gd-static-overlap-', async (tmp) => {
      for (const [label, outputPath] of [
        ['direct', 'static'],
        ['nested', 'static/out'],
        ['project-root', '.'],
        ['case-variant', 'STATIC'],
      ]) {
        const proj = path.join(tmp, label);
        writeProjectConfig(proj, {
          version: 1,
          title: label,
          paths: { output: outputPath },
          staticFiles: ['install.sh'],
        });
        assert.throws(() => loadConfig(proj), /overlaps with static|project root/i, label);
      }

      const symProj = path.join(tmp, 'sym-out');
      mkdirSync(path.join(symProj, 'static'), { recursive: true });
      symlinkSync(path.join(symProj, 'static'), path.join(symProj, 'out'));
      writeProjectConfig(symProj, {
        version: 1,
        title: 'Sym Out',
        paths: { output: 'out' },
        staticFiles: ['install.sh'],
      });
      assert.throws(() => loadConfig(symProj), /symlink|overlaps with static/i);
    });
  });
});

test('resolveStaticFiles resolves explicit regular files without walking and rejects missing, parent-linked, or unsafe entries', async (t) => {
  await withTempDir('gd-static-resolve-', async (tmp) => {
    await t.test('resolves exact files and ignores unlisted siblings', () => {
      const proj = path.join(tmp, 'proj');
      const staticDir = path.join(proj, 'static');
      mkdirSync(staticDir, { recursive: true });
      writeProjectConfig(proj, {
        version: 1,
        title: 'Proj',
        staticFiles: ['install.sh', 'install.ps1'],
      });
      writeFileSync(path.join(staticDir, 'install.sh'), SAMPLE_SH);
      writeFileSync(path.join(staticDir, 'install.ps1'), SAMPLE_PS1);
      writeFileSync(path.join(staticDir, '.gitattributes'), EXPECTED_STATIC_GITATTRIBUTES, 'utf8');
      writeFileSync(path.join(staticDir, 'unlisted.txt'), 'ignored\n', 'utf8');

      const resolved = resolveStaticFiles(loadConfig(proj));
      assert.deepEqual(resolved.map((item) => item.name), ['install.sh', 'install.ps1']);
      assert.equal(resolved[0].relativeSourcePath, 'static/install.sh');
      assert.equal(resolved[1].relativeSourcePath, 'static/install.ps1');
    });

    await t.test('rejects missing static/ directory and missing listed file', () => {
      const missingFileProj = path.join(tmp, 'missing-file');
      mkdirSync(path.join(missingFileProj, 'static'), { recursive: true });
      writeProjectConfig(missingFileProj, {
        version: 1,
        title: 'Missing',
        staticFiles: ['install.sh'],
      });
      assert.throws(
        () => resolveStaticFiles(loadConfig(missingFileProj)),
        (err) => err.code === 'missing-static-file',
      );

      const missingDirProj = path.join(tmp, 'missing-dir');
      writeProjectConfig(missingDirProj, {
        version: 1,
        title: 'Missing Dir',
        staticFiles: ['install.sh'],
      });
      assert.throws(
        () => resolveStaticFiles(loadConfig(missingDirProj)),
        (err) => err.code === 'missing-static-file',
      );
    });

    await t.test('rejects symlinked static/ dir, symlinked file, directory entry, and symlinked projectRoot parent', () => {
      const externalStatic = path.join(tmp, 'external-static');
      mkdirSync(externalStatic, { recursive: true });
      writeFileSync(path.join(externalStatic, 'install.sh'), SAMPLE_SH);

      const symDirProj = path.join(tmp, 'sym-dir');
      writeProjectConfig(symDirProj, {
        version: 1,
        title: 'Sym Dir',
        staticFiles: ['install.sh'],
      });
      symlinkSync(externalStatic, path.join(symDirProj, 'static'));
      assert.throws(
        () => resolveStaticFiles(loadConfig(symDirProj)),
        (err) => err.code === 'unsafe-static-file',
      );

      const symFileProj = path.join(tmp, 'sym-file');
      mkdirSync(path.join(symFileProj, 'static'), { recursive: true });
      writeProjectConfig(symFileProj, {
        version: 1,
        title: 'Sym File',
        staticFiles: ['install.sh'],
      });
      symlinkSync(path.join(externalStatic, 'install.sh'), path.join(symFileProj, 'static', 'install.sh'));
      assert.throws(
        () => resolveStaticFiles(loadConfig(symFileProj)),
        (err) => err.code === 'unsafe-static-file',
      );

      const dirFileProj = path.join(tmp, 'dir-file');
      mkdirSync(path.join(dirFileProj, 'static', 'install.sh'), { recursive: true });
      writeProjectConfig(dirFileProj, {
        version: 1,
        title: 'Dir File',
        staticFiles: ['install.sh'],
      });
      assert.throws(
        () => resolveStaticFiles(loadConfig(dirFileProj)),
        (err) => err.code === 'unsafe-static-file',
      );

      // Symlinked static/ via parent alias still resolves real path mismatch or symlink check
      const realParent = path.join(tmp, 'real-parent');
      const linkParent = path.join(tmp, 'link-parent');
      mkdirSync(path.join(realParent, 'proj', 'static'), { recursive: true });
      writeFileSync(path.join(realParent, 'proj', 'static', 'install.sh'), SAMPLE_SH);
      writeProjectConfig(path.join(realParent, 'proj'), {
        version: 1,
        title: 'Parent Link',
        staticFiles: ['install.sh'],
      });
      symlinkSync(realParent, linkParent);
      // Confirm loadConfig via symlinked parent resolves cleanly to the real directory (no escape)
      const parentResolved = resolveStaticFiles(loadConfig(path.join(linkParent, 'proj')));
      assert.equal(parentResolved[0].sourcePath, path.join(realParent, 'proj', 'static', 'install.sh'));
    });
  });
});

test('validateStaticFileCollisions catches case-insensitive document route and redirect collisions for both installers', () => {
  const cfg = { staticFiles: ['install.sh', 'install.ps1'] };

  assert.doesNotThrow(() =>
    validateStaticFileCollisions(
      cfg,
      [{ route: '/', outputRelPath: 'index.html', relPath: 'pages/index.md' }],
      [{ from: '/old-guide/', to: '/' }],
    ),
  );

  for (const [doc, redirects, pattern] of [
    [[{ route: '/install.sh/', outputRelPath: 'Install.sh/index.html', relPath: 'pages/install.sh.md' }], [], /collides with static file "install\.sh"/i],
    [[{ route: '/install.ps1/', outputRelPath: 'INSTALL.PS1/index.html', relPath: 'pages/install.ps1.md' }], [], /collides with static file "install\.ps1"/i],
    [[], [{ from: '/install.sh/', to: '/' }], /Redirect stub.*collides with static file "install\.sh"/i],
    [[], [{ from: '/install.sh', to: '/' }], /Redirect stub.*collides with static file "install\.sh"/i],
    [[], [{ from: '/INSTALL.SH/', to: '/' }], /Redirect stub.*collides with static file "install\.sh"/i],
    [[], [{ from: '/install.ps1/', to: '/' }], /Redirect stub.*collides with static file "install\.ps1"/i],
  ]) {
    assert.throws(() => validateStaticFileCollisions(cfg, doc, redirects), pattern);
  }
});

test('writeStaticFiles copies exact bytes with 0644 mode, rejects collisions and symlinks, records manifest digests, and preserves prior output on rollback', async (t) => {
  await withTempDir('gd-static-write-', async (tmp) => {
    const proj = path.join(tmp, 'proj');
    const staticDir = path.join(proj, 'static');
    mkdirSync(staticDir, { recursive: true });
    writeProjectConfig(proj, {
      version: 1,
      title: 'Static Write',
      siteUrl: 'https://example.invalid/',
      staticFiles: ['install.sh', 'install.ps1'],
    });
    writeFileSync(path.join(staticDir, 'install.sh'), SAMPLE_SH);
    chmodSync(path.join(staticDir, 'install.sh'), 0o755);
    writeFileSync(path.join(staticDir, 'install.ps1'), SAMPLE_PS1);
    writeFileSync(path.join(staticDir, '.gitattributes'), EXPECTED_STATIC_GITATTRIBUTES, 'utf8');
    writeFileSync(path.join(staticDir, 'unlisted.txt'), 'must not copy\n', 'utf8');

    const cfg = loadConfig(proj);

    await t.test('copies exact bytes, normalizes 0755 to 0644, excludes unlisted files, and records manifest digests', async () => {
      const staging = createStagingDirectory(cfg.paths.output);
      writeFileSync(path.join(staging, 'index.html'), '<!doctype html><title>Home</title>\n', 'utf8');
      writeRedirectStubs(staging, [{ from: '/old/', to: '/' }], cfg.siteUrl);
      const written = writeStaticFiles(staging, cfg);
      assert.deepEqual(
        written.map((w) => ({ name: w.name, outputRelPath: w.outputRelPath, bytes: w.bytes, sha256: w.sha256 })),
        [
          { name: 'install.sh', outputRelPath: 'install.sh', bytes: SAMPLE_SH.length, sha256: sha256(SAMPLE_SH) },
          { name: 'install.ps1', outputRelPath: 'install.ps1', bytes: SAMPLE_PS1.length, sha256: sha256(SAMPLE_PS1) },
        ],
      );
      assert.equal(existsSync(path.join(staging, '.gitattributes')), false);
      assert.equal(existsSync(path.join(staging, 'unlisted.txt')), false);
      assert.equal(lstatSync(path.join(staging, 'install.sh')).mode & 0o777, 0o644);
      assert.equal(lstatSync(path.join(staging, 'install.ps1')).mode & 0o777, 0o644);

      const manifest = await atomicSwapWithManifest({
        projectRoot: cfg.projectRoot,
        outputDir: cfg.paths.output,
        stagingDir: staging,
        wordpressVersion: 'test',
        preview: false,
        redirects: [{ from: '/old/', to: '/' }],
        redirectSiteUrl: cfg.siteUrl,
      });
      const distTree = walkTree(cfg.paths.output);
      assertNoForbiddenStaticFiles(distTree, 'dist');
      assert.ok(distTree.files.includes('install.sh'));
      assert.ok(distTree.files.includes('install.ps1'));
      assert.equal(distTree.files.includes('.gitattributes'), false);
      assert.equal(distTree.files.includes('unlisted.txt'), false);
      assert.deepEqual(readFileSync(path.join(cfg.paths.output, 'install.sh')), SAMPLE_SH);
      assert.deepEqual(readFileSync(path.join(cfg.paths.output, 'install.ps1')), SAMPLE_PS1);
      const entrySh = manifest.files.find((f) => f.path === 'install.sh');
      const entryPs1 = manifest.files.find((f) => f.path === 'install.ps1');
      assert.equal(entrySh?.sha256, sha256(SAMPLE_SH));
      assert.equal(entrySh?.size, SAMPLE_SH.length);
      assert.equal(entryPs1?.sha256, sha256(SAMPLE_PS1));
      assert.equal(entryPs1?.size, SAMPLE_PS1.length);
    });

    await t.test('rejects case-folded collisions, redirect collisions, pre-existing staging symlink, and symlinked staging dir', () => {
      const stagingCase = createStagingDirectory(cfg.paths.output);
      writeFileSync(path.join(stagingCase, 'INSTALL.SH'), 'collide\n', 'utf8');
      assert.throws(() => writeStaticFiles(stagingCase, cfg), /collides with an existing generated file/i);
      rmSync(stagingCase, { recursive: true, force: true });

      const stagingRedirect = createStagingDirectory(cfg.paths.output);
      writeRedirectStubs(stagingRedirect, [{ from: '/install.sh/', to: '/' }], cfg.siteUrl);
      assert.throws(() => writeStaticFiles(stagingRedirect, cfg), /collides with an existing generated file/i);
      rmSync(stagingRedirect, { recursive: true, force: true });

      const stagingPreLink = createStagingDirectory(cfg.paths.output);
      symlinkSync(path.join(staticDir, 'install.sh'), path.join(stagingPreLink, 'install.sh'));
      assert.throws(() => writeStaticFiles(stagingPreLink, cfg), /collides with an existing generated file/i);
      rmSync(stagingPreLink, { recursive: true, force: true });

      const realStaging = path.join(tmp, 'real-staging');
      const symStaging = path.join(tmp, 'sym-staging');
      mkdirSync(realStaging);
      symlinkSync(realStaging, symStaging);
      assert.throws(() => writeStaticFiles(symStaging, cfg), /must be a real directory/i);
    });

    await t.test('atomicSwapWithManifest rollback preserves prior dist/ and manifest and cleans up staging', async () => {
      const priorManifestBytes = readFileSync(path.join(cfg.projectRoot, BUILD_MANIFEST_RELATIVE_PATH));
      const priorIndexBytes = readFileSync(path.join(cfg.paths.output, 'index.html'));
      const stagingFail = createStagingDirectory(cfg.paths.output);
      writeFileSync(path.join(stagingFail, 'index.html'), '<!doctype html><title>Broken</title>\n', 'utf8');
      writeStaticFiles(stagingFail, cfg);
      await assert.rejects(
        () =>
          atomicSwapWithManifest({
            projectRoot: cfg.projectRoot,
            outputDir: cfg.paths.output,
            stagingDir: stagingFail,
            wordpressVersion: 'test',
            preview: false,
            afterSwapHook: () => {
              throw new Error('simulated swap failure');
            },
          }),
        /simulated swap failure/,
      );
      assert.equal(existsSync(stagingFail), false, 'failed staging directory must be cleaned up');
      assert.deepEqual(readFileSync(path.join(cfg.paths.output, 'index.html')), priorIndexBytes);
      assert.deepEqual(readFileSync(path.join(cfg.projectRoot, BUILD_MANIFEST_RELATIVE_PATH)), priorManifestBytes);
    });

    await t.test('src/build/index.js invokes validateStaticFileCollisions, writeRedirectStubs, writeStaticFiles, and atomicSwapWithManifest in executable order', () => {
      const code = stripJsCommentsPreserveStrings(readFileSync(path.join(REPO_ROOT, 'src', 'build', 'index.js'), 'utf8'));
      const collisionCall = code.match(/\bvalidateStaticFileCollisions\s*\(/);
      const redirectCalls = [...code.matchAll(/\bwriteRedirectStubs\s*\(\s*stagingDir\b/g)];
      const staticCalls = [...code.matchAll(/\bwriteStaticFiles\s*\(\s*stagingDir\s*,\s*config\s*\)/g)];
      const swapCalls = [...code.matchAll(/\batomicSwapWithManifest\s*\(\s*\{/g)];
      assert.ok(collisionCall, 'src/build/index.js must call validateStaticFileCollisions');
      assert.equal(redirectCalls.length, 1, 'expected exactly one writeRedirectStubs call in build pipeline');
      assert.equal(staticCalls.length, 1, 'expected exactly one writeStaticFiles call in build pipeline');
      assert.equal(swapCalls.length, 1, 'expected exactly one atomicSwapWithManifest call in build pipeline');
      assert.ok(staticCalls[0].index > redirectCalls[0].index);
      assert.ok(swapCalls[0].index > staticCalls[0].index);
    });
  });
});

test('content graph, gutendocs check, rendered link checks, and AssetPipeline treat configured staticFiles as first-class targets', async (t) => {
  await t.test('real public-docs/marketing passes runProjectCheck with zero errors and zero warnings', async () => {
    const res = await runProjectCheck({ cwd: path.join(REPO_ROOT, 'public-docs', 'marketing') });
    assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
    assert.equal(res.errorCount, 0);
    assert.equal(res.warningCount, 0);
  });

  await withTempDir('gd-static-links-', async (tmp) => {
    const writeFixture = (name, staticFiles, indexBody, licensingBody = '# Licensing\n') => {
      const root = path.join(tmp, name);
      mkdirSync(path.join(root, 'docs', 'pages'), { recursive: true });
      if (staticFiles.length > 0) {
        mkdirSync(path.join(root, 'static'), { recursive: true });
        for (const f of staticFiles) {
          writeFileSync(path.join(root, 'static', f), f.endsWith('.sh') ? SAMPLE_SH : SAMPLE_PS1);
        }
      }
      writeProjectConfig(root, {
        version: 1,
        title: 'Marketing',
        siteUrl: 'https://gutendocs.com/',
        ...(staticFiles.length > 0 ? { staticFiles } : {}),
      });
      writeFileSync(path.join(root, 'docs', 'pages', 'index.md'), `---\ntitle: Home\n---\n\n${indexBody}\n`, 'utf8');
      writeFileSync(path.join(root, 'docs', 'pages', 'licensing.md'), `---\ntitle: Licensing\n---\n\n${licensingBody}\n`, 'utf8');
      return root;
    };

    await t.test('accepts valid absolute, root-relative, and relative staticFiles links with zero errors/warnings and intact rewrites', async () => {
      const root = writeFixture(
        'valid',
        ['install.sh', 'install.ps1'],
        '[Abs](https://gutendocs.com/install.sh) [Root](/install.sh) [Rel](./install.sh)',
        '[Ps1](../install.ps1) [AbsPs1](https://gutendocs.com/install.ps1)',
      );
      const cfg = loadConfig(root);
      const graph = buildContentGraph(cfg);
      const validation = validateContentGraph(graph, { config: cfg });
      assert.equal(validation.ok, true, JSON.stringify(validation.diagnostics));
      assert.equal(validation.errors.length, 0);
      assert.equal(validation.warnings.length, 0);

      const staticRefs = graph.references.filter((r) => r.kind === 'static');
      assert.deepEqual(
        staticRefs.map((r) => ({ rawTarget: r.rawTarget, resolvedTarget: r.resolvedTarget })),
        [
          { rawTarget: 'https://gutendocs.com/install.sh', resolvedTarget: '/install.sh' },
          { rawTarget: '/install.sh', resolvedTarget: '/install.sh' },
          { rawTarget: './install.sh', resolvedTarget: '/install.sh' },
          { rawTarget: '../install.ps1', resolvedTarget: '/install.ps1' },
          { rawTarget: 'https://gutendocs.com/install.ps1', resolvedTarget: '/install.ps1' },
        ],
      );

      const checkRes = await runProjectCheck({ cwd: root });
      assert.equal(checkRes.ok, true, JSON.stringify(checkRes.diagnostics));
      assert.equal(checkRes.errorCount, 0);
      assert.equal(checkRes.warningCount, 0);

      const homeDoc = graph.documents.find((d) => d.route === '/');
      const licensingDoc = graph.documents.find((d) => d.route === '/licensing/');
      assert.deepEqual(
        diagnoseRenderedLinks(graph, {
          key: homeDoc.key,
          html: '<a href="https://gutendocs.com/install.sh">a</a><a href="install.sh">b</a><a href="/install.sh">c</a>',
        }),
        [],
      );
      assert.deepEqual(
        diagnoseRenderedLinks(graph, {
          key: licensingDoc.key,
          html: '<a href="../install.sh">a</a><a href="/install.ps1">b</a>',
        }),
        [],
      );

      const pipeline = new AssetPipeline({
        config: cfg,
        stagingDir: path.join(tmp, 'stage-valid'),
        playgroundOrigin: 'http://127.0.0.1:9400',
        documents: graph.documents,
        imageProcessor: {},
      });
      assert.equal(
        await pipeline.rewriteHyperlink('https://gutendocs.com/install.sh', { doc: homeDoc, fromOutputRelPath: 'index.html' }),
        'https://gutendocs.com/install.sh',
      );
      assert.equal(
        await pipeline.rewriteHyperlink('/install.sh', { doc: homeDoc, fromOutputRelPath: 'index.html' }),
        'install.sh',
      );
      assert.equal(
        await pipeline.rewriteHyperlink('/install.sh', { doc: licensingDoc, fromOutputRelPath: 'licensing/index.html' }),
        '../install.sh',
      );
      assert.equal(
        await pipeline.rewriteHyperlink('./install.sh', { doc: homeDoc, fromOutputRelPath: 'index.html' }),
        'install.sh',
      );
      assert.equal(
        await pipeline.rewriteHyperlink('../install.ps1', { doc: licensingDoc, fromOutputRelPath: 'licensing/index.html' }),
        '../install.ps1',
      );
    });

    await t.test('rejects unconfigured, extra-segment, trailing-slash, case-mismatched, and empty-config static paths as broken-link', async () => {
      const badRoot = writeFixture(
        'bad',
        ['install.sh', 'install.ps1'],
        '[Missing](/missing.sh) [AbsMissing](https://gutendocs.com/missing.sh) [Extra](/install.sh/extra) [Slash](/install.sh/) [Case](/INSTALL.SH)',
      );
      const badCfg = loadConfig(badRoot);
      const badGraph = buildContentGraph(badCfg);
      const badVal = validateContentGraph(badGraph, { config: badCfg });
      assert.equal(badVal.ok, false);
      assert.equal(badVal.warnings.length, 0);
      assert.deepEqual(
        badVal.errors.map((e) => ({ code: e.code, target: e.target })),
        [
          { code: 'broken-link', target: '/missing.sh' },
          { code: 'broken-link', target: 'https://gutendocs.com/missing.sh' },
          { code: 'broken-link', target: '/install.sh/extra' },
          { code: 'broken-link', target: '/install.sh/' },
          { code: 'broken-link', target: '/INSTALL.SH' },
        ],
      );

      const homeDoc = badGraph.documents.find((d) => d.route === '/');
      const renderedDiags = diagnoseRenderedLinks(badGraph, {
        key: homeDoc.key,
        html: '<a href="/missing.sh">a</a><a href="/install.sh/extra">b</a><a href="/install.sh/">c</a><a href="/INSTALL.SH">d</a>',
      });
      assert.deepEqual(
        renderedDiags.map((d) => ({ code: d.code, target: d.target })),
        [
          { code: 'broken-link', target: '/missing.sh' },
          { code: 'broken-link', target: '/install.sh/extra' },
          { code: 'broken-link', target: '/install.sh/' },
          { code: 'broken-link', target: '/INSTALL.SH' },
        ],
      );

      const badPipeline = new AssetPipeline({
        config: badCfg,
        stagingDir: path.join(tmp, 'stage-bad'),
        playgroundOrigin: 'http://127.0.0.1:9400',
        documents: badGraph.documents,
        imageProcessor: {},
      });
      for (const badHref of ['/missing.sh', '/install.sh/extra', '/install.sh/', '/INSTALL.SH', '../install.sh']) {
        await assert.rejects(
          () => badPipeline.rewriteHyperlink(badHref, { doc: homeDoc, fromOutputRelPath: 'index.html' }),
          /Unresolved internal link/i,
          `expected rejection for ${badHref}`,
        );
      }

      const emptyRoot = writeFixture('empty', [], '[Unconfigured](/install.sh) [Abs](https://gutendocs.com/install.sh)');
      const emptyCfg = loadConfig(emptyRoot);
      const emptyGraph = buildContentGraph(emptyCfg);
      const emptyVal = validateContentGraph(emptyGraph, { config: emptyCfg });
      assert.equal(emptyVal.ok, false);
      assert.equal(emptyVal.warnings.length, 0);
      assert.deepEqual(
        emptyVal.errors.map((e) => ({ code: e.code, target: e.target })),
        [
          { code: 'broken-link', target: '/install.sh' },
          { code: 'broken-link', target: 'https://gutendocs.com/install.sh' },
        ],
      );

      const emptyPipeline = new AssetPipeline({
        config: emptyCfg,
        stagingDir: path.join(tmp, 'stage-empty'),
        playgroundOrigin: 'http://127.0.0.1:9400',
        documents: emptyGraph.documents,
        imageProcessor: {},
      });
      await assert.rejects(
        () => emptyPipeline.rewriteHyperlink('/install.sh', { doc: emptyGraph.documents[0], fromOutputRelPath: 'index.html' }),
        /Unresolved internal link/i,
      );
    });
  });
});

// Group 2: strict .github/ exclusion, bin/sync-public allowlist, bin/mac, licensing, npm pack

test('repository excludes .github/ completely', () => {
  assert.equal(existsSync(path.join(REPO_ROOT, '.github')), false, '.github/ must not exist in repository');
});

test('public-docs/docs does not configure or store marketing static installers', () => {
  const docsCfg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'gutendocs.json'), 'utf8'));
  assert.deepEqual(docsCfg.staticFiles ?? [], []);
  assert.equal(existsSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'static', 'install.sh')), false);
  assert.equal(existsSync(path.join(REPO_ROOT, 'public-docs', 'docs', 'static', 'install.ps1')), false);
});

test(
  'bin/sync-public --export-dir and bare-repo sync export static scripts, markers, and licenses while excluding .github/ and bin/mac',
  { skip: !HAS_BIN_DIR },
  async () => {
    // Inside an internal checkout with bin/, all expected wrapper scripts must be present.
    assert.equal(existsSync(SYNC_SCRIPT), true, 'bin/sync-public must exist');
    assert.equal(existsSync(CHECK_SCRIPT), true, 'bin/check must exist');
    assert.equal(existsSync(DEPLOY_SCRIPT), true, 'bin/deploy must exist');
    assert.equal(existsSync(MAC_SCRIPT), true, 'bin/mac must exist');
    const bashCheck = spawnSync('bash', ['-n', MAC_SCRIPT], { encoding: 'utf8' });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);

    await withTempDir('gd-sync-export-', async (tmp) => {
      // Export HEAD so concurrent working-tree edits to install.sh/install.ps1 do not race this suite.
      const exportDir = path.join(tmp, 'export');
      const res = spawnSync('bash', [SYNC_SCRIPT, '--export-dir', exportDir, 'HEAD'], {
        cwd: REPO_ROOT,
        env: offlineGitEnv(),
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);

      const tree = walkTree(exportDir);
      assertNoForbiddenStaticFiles(tree, 'sync-public export');

      for (const rel of [
        'public-docs/marketing/static/install.sh',
        'public-docs/marketing/static/install.ps1',
        'public-docs/marketing/static/.gitattributes',
      ]) {
        assert.deepEqual(
          readFileSync(path.join(exportDir, ...rel.split('/'))),
          readCommitted(rel),
          `exported ${rel} must match HEAD byte-for-byte`,
        );
      }

      assert.equal(
        readFileSync(path.join(exportDir, 'public-docs/marketing/static/.gitattributes'), 'utf8'),
        EXPECTED_STATIC_GITATTRIBUTES,
      );
      assert.equal(readFileSync(path.join(exportDir, '.gitattributes'), 'utf8'), EXPECTED_ROOT_GITATTRIBUTES);
      assert.equal(
        readFileSync(path.join(exportDir, 'src/cli/public-revision.txt'), 'utf8'),
        EXPECTED_PUBLIC_REVISION,
      );

      assert.deepEqual(tree.files.filter((p) => p.startsWith('.github/')), []);
      assert.equal(existsSync(path.join(exportDir, '.github')), false);
      assert.equal(existsSync(path.join(exportDir, 'bin')), false);
      assert.equal(existsSync(path.join(exportDir, 'bin/mac')), false);

      assert.match(readFileSync(path.join(exportDir, 'LICENSE'), 'utf8'), /Business Source License 1\.1/);
      assertGpl2OrLater(readFileSync(path.join(exportDir, 'src/wp-bridge/LICENSE'), 'utf8'), 'export src/wp-bridge/LICENSE');
      assert.deepEqual(
        tree.files.filter((p) => PHP_EXT_RE.test(p) && !p.startsWith('src/wp-bridge/')),
        [],
      );
      assert.equal(
        tree.files
          .filter((p) => /^src\/.*\.(?:[cm]?js|[cm]?ts)$/.test(p))
          .some((p) =>
            PLAYGROUND_IMPORT_RE.test(
              stripJsCommentsPreserveStrings(readFileSync(path.join(exportDir, ...p.split('/')), 'utf8')),
            ),
          ),
        false,
      );
      const exportPkg = JSON.parse(readFileSync(path.join(exportDir, 'package.json'), 'utf8'));
      assert.equal(
        Object.keys({ ...exportPkg.dependencies, ...exportPkg.devDependencies }).some((d) =>
          d.startsWith('@wp-playground/'),
        ),
        true,
        'sanity check: dependency list read properly',
      );

      // Bare-repo sync + export-subst commit expansion + idempotent skip
      const bareRepo = path.join(tmp, 'public-bare.git');
      execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { env: offlineGitEnv() });
      const syncEnv = offlineGitEnv({ GUTENDOCS_PUBLIC_REMOTE: bareRepo });
      const sync1 = spawnSync('bash', [SYNC_SCRIPT, 'HEAD'], { cwd: REPO_ROOT, env: syncEnv, encoding: 'utf8' });
      assert.equal(sync1.status, 0, sync1.stderr);
      const publicSha = execFileSync('git', ['-C', bareRepo, 'rev-parse', 'main'], {
        env: offlineGitEnv(),
        encoding: 'utf8',
      }).trim();
      assert.match(publicSha, /^[0-9a-f]{40}$/);

      const commitDir = path.join(tmp, 'commit-archive');
      mkdirSync(commitDir);
      const tarBuf = execFileSync('git', ['-C', bareRepo, 'archive', '--format=tar', 'main'], {
        env: offlineGitEnv(),
        maxBuffer: 64 * 1024 * 1024,
      });
      execFileSync('tar', ['-xf', '-', '-C', commitDir], { input: tarBuf, env: offlineGitEnv() });
      assert.equal(readFileSync(path.join(commitDir, 'src/cli/public-revision.txt'), 'utf8'), `${publicSha}\n`);
      assert.equal(existsSync(path.join(commitDir, '.github')), false);
      assert.deepEqual(
        readFileSync(path.join(commitDir, 'public-docs/marketing/static/install.ps1')),
        readCommitted('public-docs/marketing/static/install.ps1'),
      );

      const sync2 = spawnSync('bash', [SYNC_SCRIPT, 'HEAD'], { cwd: REPO_ROOT, env: syncEnv, encoding: 'utf8' });
      assert.equal(sync2.status, 0, sync2.stderr);
      assert.match(sync2.stdout, /already up to date/);
    });
  },
);

test(
  'bin/sync-public and bin/check strictly reject all .github/ paths and static/ defects',
  { skip: !HAS_BIN_DIR },
  async (t) => {
    await withTempDir('gd-github-boundary-', async (tmp) => {
      const repoDir = path.join(tmp, 'repo');
      createMinimalCheckRepo(repoDir);

      const env = offlineGitEnv();
      execFileSync('git', ['init', '-b', 'main', repoDir], { env });
      execFileSync('git', ['-C', repoDir, 'add', '-A'], { env });
      execFileSync('git', ['-C', repoDir, 'commit', '--quiet', '-m', 'Baseline'], { env });

      await t.test('rejects committed and untracked .github/ files (including verify-windows-install.yml) and symlinked .github', async () => {
        const cloneBaseline = (name) => {
          const cloneDir = path.join(tmp, name);
          execFileSync('cp', ['-a', repoDir, cloneDir], { env });
          return cloneDir;
        };

        await runPool(
          [
            // Committed .github/workflows/verify-windows-install.yml
            async () => {
              const cloneDir = cloneBaseline('gh-committed');
              mkdirSync(path.join(cloneDir, '.github', 'workflows'), { recursive: true });
              writeFileSync(path.join(cloneDir, WORKFLOW_REL), 'name: win\non: workflow_dispatch\n', 'utf8');
              execFileSync('git', ['-C', cloneDir, 'add', '-A'], { env });
              execFileSync('git', ['-C', cloneDir, 'commit', '--quiet', '-m', 'Add workflow'], { env });

              const exportDir = path.join(tmp, 'export-gh');
              const [syncRef, syncCheckRef, checkRef] = await Promise.all([
                runCommandAsync('bash', [path.join(cloneDir, 'bin', 'sync-public'), '--export-dir', exportDir, 'HEAD'], {
                  cwd: cloneDir,
                  env,
                }),
                runCommandAsync('bash', [path.join(cloneDir, 'bin', 'sync-public'), '--check', 'HEAD'], {
                  cwd: cloneDir,
                  env,
                }),
                runCommandAsync('bash', [path.join(cloneDir, 'bin', 'check'), '--fast'], {
                  cwd: cloneDir,
                  env,
                }),
              ]);
              assert.notEqual(syncRef.status, 0);
              assert.match(syncRef.stderr, /forbidden \.github/i);
              assert.notEqual(syncCheckRef.status, 0);
              assert.match(syncCheckRef.stderr, /forbidden \.github/i);
              assert.notEqual(checkRef.status, 0);
              assert.match(checkRef.stderr, /\.github\/ paths are forbidden/i);
            },
            ...[
              ['untracked workflow', 'gh-untracked-workflow', (cloneDir) => {
                mkdirSync(path.join(cloneDir, '.github', 'workflows'), { recursive: true });
                writeFileSync(path.join(cloneDir, '.github', 'workflows', 'extra.yml'), 'name: extra\non: workflow_dispatch\n', 'utf8');
              }],
              ['untracked CODEOWNERS', 'gh-untracked-codeowners', (cloneDir) => {
                mkdirSync(path.join(cloneDir, '.github'), { recursive: true });
                writeFileSync(path.join(cloneDir, '.github', 'CODEOWNERS'), '* @example\n', 'utf8');
              }],
              ['symlinked .github', 'gh-symlink', (cloneDir) => {
                const outside = path.join(tmp, 'outside-gh');
                mkdirSync(outside, { recursive: true });
                symlinkSync(outside, path.join(cloneDir, '.github'));
              }],
            ].map(([label, dirName, create]) => async () => {
              const cloneDir = cloneBaseline(dirName);
              create(cloneDir);
              const [syncWt, checkWt] = await Promise.all([
                runCommandAsync('bash', [path.join(cloneDir, 'bin', 'sync-public'), '--check'], {
                  cwd: cloneDir,
                  env,
                }),
                runCommandAsync('bash', [path.join(cloneDir, 'bin', 'check'), '--fast'], {
                  cwd: cloneDir,
                  env,
                }),
              ]);
              assert.notEqual(syncWt.status, 0, `sync-public must reject ${label}`);
              assert.match(syncWt.stderr, /forbidden \.github/i, `sync-public mismatch for ${label}`);
              assert.notEqual(checkWt.status, 0, `bin/check must reject ${label}`);
              assert.match(checkWt.stderr, /\.github\/ paths are forbidden/i, `bin/check mismatch for ${label}`);
            }),
          ],
          3,
          (fn) => fn(),
        );
      });

      await t.test('bin/check validates public-docs/marketing/static/ defects', async () => {
        const cases = [
          ['PHP file', 'php', (_cloneDir, staticDir) => writeFileSync(path.join(staticDir, 'leak.php'), '<?php echo 1;\n'), /PHP file/i],
          ['symlink', 'symlink', (cloneDir, staticDir) => symlinkSync(path.join(cloneDir, 'README.md'), path.join(staticDir, 'link.sh')), /regular file/i],
          ['CRLF in install.sh', 'crlf', (_cloneDir, staticDir) => writeFileSync(path.join(staticDir, 'install.sh'), 'echo hi\r\n'), /LF line endings/i],
          ['BOM in install.ps1', 'bom', (_cloneDir, staticDir) => writeFileSync(path.join(staticDir, 'install.ps1'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), SAMPLE_PS1])), /BOM/i],
          ['non-ASCII in install.ps1', 'nonascii', (_cloneDir, staticDir) => writeFileSync(path.join(staticDir, 'install.ps1'), '# caf\u00e9\n'), /ASCII-only/i],
          ['syntax error in install.sh', 'syntax', (_cloneDir, staticDir) => writeFileSync(path.join(staticDir, 'install.sh'), 'if true; then\n'), /syntax error|unexpected end/i],
        ];
        await runPool(cases, 3, async ([label, slug, mutate, pattern]) => {
          const cloneDir = path.join(tmp, `static-${slug}`);
          execFileSync('cp', ['-a', repoDir, cloneDir], { env });
          const staticDir = path.join(cloneDir, 'public-docs', 'marketing', 'static');
          mkdirSync(staticDir, { recursive: true });
          writeFileSync(path.join(staticDir, 'install.sh'), SAMPLE_SH);
          writeFileSync(path.join(staticDir, 'install.ps1'), SAMPLE_PS1);
          mutate(cloneDir, staticDir);
          const res = await runCommandAsync('bash', [path.join(cloneDir, 'bin', 'check'), '--fast'], {
            cwd: cloneDir,
            env,
          });
          assert.notEqual(res.status, 0, `bin/check must reject static/ ${label}`);
          assert.match(res.stderr, pattern, `bin/check mismatch for static/ ${label}`);
        });
      });
    });
  },
);

test('npm pack --dry-run excludes static installer sources, prepared workflow, and bin/mac', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(raw);
  const packEntry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const paths = new Set(packEntry.files.map((item) => item.path));

  for (const excluded of [
    'public-docs/marketing/static/install.sh',
    'public-docs/marketing/static/install.ps1',
    'public-docs/marketing/static/.gitattributes',
    WORKFLOW_REL,
    'bin/mac',
  ]) {
    assert.equal(paths.has(excluded), false, `npm pack must exclude ${excluded}`);
  }
  assert.equal(paths.has('LICENSE'), true);
  assert.equal(paths.has('src/wp-bridge/LICENSE'), true);
  assertGpl2OrLater(readFileSync(path.join(REPO_ROOT, 'src', 'wp-bridge', 'LICENSE'), 'utf8'), 'src/wp-bridge/LICENSE');
});

// Group 3: src/deploy/static-delivery.js and bin/deploy guards and HTTP smoke rehearsals

test('validateStaticScriptBytes accepts clean LF/ASCII scripts and rejects empty, BOM, CR, bare CR, control bytes, and non-ASCII .ps1', () => {
  const okSh = validateStaticScriptBytes(SAMPLE_SH, 'install.sh');
  assert.equal(okSh.ok, true);
  assert.equal(okSh.sha256, sha256(SAMPLE_SH));
  assert.equal(okSh.byteLength, SAMPLE_SH.length);

  const okPs1 = validateStaticScriptBytes(SAMPLE_PS1, 'install.ps1');
  assert.equal(okPs1.ok, true);
  assert.equal(okPs1.sha256, sha256(SAMPLE_PS1));

  assert.equal(validateStaticScriptBytes(Buffer.alloc(0), 'install.sh').ok, false);
  assert.match(validateStaticScriptBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), SAMPLE_SH]), 'install.sh').errors.join(' '), /BOM/);
  assert.match(validateStaticScriptBytes(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), SAMPLE_PS1]), 'install.ps1').errors.join(' '), /BOM/);
  assert.match(validateStaticScriptBytes(Buffer.from('echo hi\r\n', 'utf8'), 'install.sh').errors.join(' '), /LF line endings/);
  assert.match(validateStaticScriptBytes(Buffer.from('echo hi\recho bye\n', 'utf8'), 'install.sh').errors.join(' '), /LF line endings/);
  assert.match(validateStaticScriptBytes(Buffer.from('Write-Output ok\r\n', 'utf8'), 'install.ps1').errors.join(' '), /LF line endings/);
  assert.match(validateStaticScriptBytes(Buffer.from('# caf\u00e9\n', 'utf8'), 'install.ps1').errors.join(' '), /ASCII-only/);
  for (const ctrl of [0x00, 0x07, 0x0b, 0x0c, 0x1b, 0x7f]) {
    const buf = Buffer.from([0x23, ctrl, 0x0a]);
    assert.match(
      validateStaticScriptBytes(buf, 'install.ps1').errors.join(' '),
      /ASCII-only/,
      `expected .ps1 rejection for control byte 0x${ctrl.toString(16)}`,
    );
  }
});

test('verifyStaticDeliveryGuard validates digests and blocks exclusions, mismatches, missing manifests, symlinks, bad scripts, and docs leaks', async (t) => {
  await t.test('passes on valid digests and rejects missing expectedStaticFiles when marketing config empties staticFiles', async () => {
    await withTempDir('gd-guard-ok-', async (tmp) => {
      const { marketingRoot, docsRoot, baseMarketingCfg } = seedGuardFixtures(tmp);
      await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
      await createBuildManifest({ projectRoot: docsRoot, outputDir: path.join(docsRoot, 'dist') });

      const ok = await verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' });
      assert.equal(ok.ok, true);
      assert.equal(ok.skipped, false);
      assert.deepEqual(
        ok.verified.map((v) => ({ name: v.name, sha256: v.sha256 })),
        [
          { name: 'install.sh', sha256: sha256(SAMPLE_SH) },
          { name: 'install.ps1', sha256: sha256(SAMPLE_PS1) },
        ],
      );

      // Removing staticFiles without expectedStaticFiles skips; passing expectedStaticFiles still enforces
      writeProjectConfig(marketingRoot, { ...baseMarketingCfg, staticFiles: [] });
      assert.deepEqual(await verifyStaticDeliveryGuard({ marketingRoot }), {
        ok: true,
        skipped: true,
        staticFiles: [],
        verified: [],
      });
      rmSync(path.join(marketingRoot, 'dist', 'install.ps1'));
      await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
      await assert.rejects(
        () =>
          verifyStaticDeliveryGuard({
            marketingRoot,
            docsRoot,
            target: 'live',
            expectedStaticFiles: ['install.sh', 'install.ps1'],
          }),
        (err) => err.code === 'STATIC_MANIFEST_MISSING',
      );
    });
  });

  await t.test('rejects exclude patterns matching either installer', async () => {
    for (const pattern of ['install.sh', '/install.sh', './install.sh', 'install.*', '*', 'install.?h', '*.sh', '*.ps1']) {
      await withTempDir('gd-guard-excl-', async (tmp) => {
        const { marketingRoot, docsRoot, baseMarketingCfg } = seedGuardFixtures(tmp);
        writeProjectConfig(marketingRoot, {
          ...baseMarketingCfg,
          deploy: {
            live: {
              plugin: 'rsync',
              options: { host: 'example.invalid', path: '~/public_html/gutendocs.com', exclude: [pattern] },
            },
          },
        });
        await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
        await createBuildManifest({ projectRoot: docsRoot, outputDir: path.join(docsRoot, 'dist') });
        await assert.rejects(
          () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' }),
          (err) => err.code === 'STATIC_FILE_EXCLUDED',
          `expected exclusion rejection for pattern ${pattern}`,
        );
      });
    }
  });

  await t.test('detects disk-vs-manifest tampering, stale manifest digest mismatch, and missing manifest', async () => {
    await withTempDir('gd-guard-digest-', async (tmp) => {
      const { marketingRoot, docsRoot } = seedGuardFixtures(tmp);
      await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
      await createBuildManifest({ projectRoot: docsRoot, outputDir: path.join(docsRoot, 'dist') });

      // Tamper dist/install.sh without rewriting manifest (caught by verifyBuildManifest and guard)
      writeFileSync(path.join(marketingRoot, 'dist', 'install.sh'), '#!/usr/bin/env bash\necho disk\n', 'utf8');
      await assert.rejects(
        () => verifyBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') }),
        /does not match build manifest.*install\.sh/i,
      );
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' }),
        /does not match build manifest.*install\.sh/i,
      );

      // Rewrite manifest with tampered bytes (caught by source-vs-manifest guard check)
      await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' }),
        (err) => err.code === 'STATIC_DIGEST_MISMATCH',
      );

      // Missing manifest file
      rmSync(path.join(marketingRoot, BUILD_MANIFEST_RELATIVE_PATH));
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' }),
        (err) => err.code === 'MANIFEST_MISSING',
      );
    });
  });

  await t.test('blocks docs leaks for both installers and rejects invalid/symlinked sources or dist symlinks', async () => {
    await withTempDir('gd-guard-leaks-', async (tmp) => {
      for (const name of ['install.sh', 'install.ps1']) {
        const sub = path.join(tmp, `leak-dist-${name}`);
        const { marketingRoot, docsRoot } = seedGuardFixtures(sub);
        writeFileSync(path.join(docsRoot, 'dist', name), name.endsWith('.sh') ? SAMPLE_SH : SAMPLE_PS1);
        await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });
        await createBuildManifest({ projectRoot: docsRoot, outputDir: path.join(docsRoot, 'dist') });
        await assert.rejects(
          () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot, target: 'live' }),
          (err) => err.code === 'DOCS_STATIC_LEAK',
        );
      }

      const subCfg = path.join(tmp, 'leak-cfg');
      const { marketingRoot: mr2, docsRoot: dr2, baseDocsCfg } = seedGuardFixtures(subCfg);
      writeProjectConfig(dr2, { ...baseDocsCfg, staticFiles: ['install.ps1'] });
      await createBuildManifest({ projectRoot: mr2, outputDir: path.join(mr2, 'dist') });
      await createBuildManifest({ projectRoot: dr2, outputDir: path.join(dr2, 'dist') });
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr2, docsRoot: dr2, target: 'live' }),
        (err) => err.code === 'DOCS_STATIC_LEAK',
      );

      const subBad = path.join(tmp, 'bad-src');
      const { marketingRoot: mr3, docsRoot: dr3 } = seedGuardFixtures(subBad);
      await createBuildManifest({ projectRoot: mr3, outputDir: path.join(mr3, 'dist') });
      await createBuildManifest({ projectRoot: dr3, outputDir: path.join(dr3, 'dist') });

      writeFileSync(path.join(mr3, 'static', 'install.sh'), 'echo hi\r\n', 'utf8');
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr3, docsRoot: dr3, target: 'live' }),
        (err) => err.code === 'STATIC_SOURCE_INVALID',
      );

      writeFileSync(path.join(mr3, 'static', 'install.sh'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), SAMPLE_SH]));
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr3, docsRoot: dr3, target: 'live' }),
        (err) => err.code === 'STATIC_SOURCE_INVALID',
      );

      writeFileSync(path.join(mr3, 'static', 'install.sh'), SAMPLE_SH);
      writeFileSync(path.join(mr3, 'static', 'install.ps1'), '# caf\u00e9\n', 'utf8');
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr3, docsRoot: dr3, target: 'live' }),
        (err) => err.code === 'STATIC_SOURCE_INVALID',
      );

      // Symlinked static source
      rmSync(path.join(mr3, 'static', 'install.sh'));
      symlinkSync(path.join(mr3, 'dist', 'install.sh'), path.join(mr3, 'static', 'install.sh'));
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr3, docsRoot: dr3, target: 'live' }),
        (err) => err.code === 'unsafe-static-file',
      );

      // Symlinked dist file
      rmSync(path.join(mr3, 'static', 'install.sh'));
      writeFileSync(path.join(mr3, 'static', 'install.sh'), SAMPLE_SH);
      writeFileSync(path.join(mr3, 'static', 'install.ps1'), SAMPLE_PS1);
      rmSync(path.join(mr3, 'dist', 'install.sh'));
      symlinkSync(path.join(mr3, 'static', 'install.sh'), path.join(mr3, 'dist', 'install.sh'));
      await assert.rejects(
        () => verifyStaticDeliveryGuard({ marketingRoot: mr3, docsRoot: dr3, target: 'live' }),
        (err) => err.code === 'OUTPUT_SYMLINK',
      );
    });
  });
});

test('validateDeletePlan and verifyDeployDeleteSafety protect host rules, installers, normalization, and target state', async (t) => {
  await t.test('validates path normalization, case folding, host rules, partial and scoped withdrawals', () => {
    assert.deepEqual(validateDeletePlan({ deletePaths: [] }), {
      ok: true,
      allowedDeletes: [],
      blockedDeletes: [],
    });

    assert.throws(
      () => validateDeletePlan({ deletePaths: ['old.html'], priorStateFiles: null }),
      (err) => err.code === 'DELETE_REQUIRES_PRIOR_STATE',
    );
    assert.throws(
      () => validateDeletePlan({ deletePaths: ['unowned.html'], priorStateFiles: ['index.html'] }),
      (err) => err.code === 'DELETE_UNOWNED_PATH',
    );
    assert.throws(
      () =>
        validateDeletePlan({
          deletePaths: ['unowned.html'],
          priorStateFiles: ['index.html'],
          allowedWithdrawals: ['unowned.html'],
        }),
      (err) => err.code === 'DELETE_UNOWNED_PATH',
    );

    for (const unsafeRel of ['./install.sh', './.htaccess', 'sub/../.htaccess', 'sub/../install.sh', '/install.sh', 'install.sh/']) {
      assert.throws(
        () => validateDeletePlan({ deletePaths: [unsafeRel], priorStateFiles: [unsafeRel] }),
        /unsafe|invalid|relative/i,
        `expected unsafe relative path rejection for ${unsafeRel}`,
      );
    }

    for (const protectedPath of ['install.sh', 'INSTALL.SH', 'install.ps1', 'INSTALL.PS1']) {
      assert.throws(
        () =>
          validateDeletePlan({
            deletePaths: [protectedPath],
            priorStateFiles: ['index.html', protectedPath],
            protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES,
          }),
        (err) => err.code === 'DELETE_PROTECTED_PATH',
      );
    }

    assert.throws(
      () =>
        validateDeletePlan({
          deletePaths: ['install.sh', 'install.ps1'],
          priorStateFiles: ['index.html', 'install.sh', 'install.ps1'],
          protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES,
          allowedWithdrawals: ['install.sh'],
        }),
      (err) => err.code === 'DELETE_PROTECTED_PATH',
    );

    for (const htaccess of ['.htaccess', '.HTACCESS', 'sub/.htaccess']) {
      assert.throws(
        () =>
          validateDeletePlan({
            deletePaths: [htaccess],
            priorStateFiles: [htaccess],
            allowedWithdrawals: [htaccess],
          }),
        (err) => err.code === 'DELETE_PROTECTED_HOST_RULE',
      );
    }

    assert.equal(
      validateDeletePlan({
        deletePaths: ['old/index.html'],
        priorStateFiles: ['index.html', 'old/index.html', 'install.sh'],
        protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES,
      }).ok,
      true,
    );
    assert.equal(
      validateDeletePlan({
        deletePaths: ['install.sh', 'install.ps1'],
        priorStateFiles: ['index.html', 'install.sh', 'install.ps1'],
        protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES,
        allowedWithdrawals: ['install.sh', 'install.ps1'],
      }).ok,
      true,
    );
  });

  await t.test('verifyDeployDeleteSafety enforces matching prior state across folder and rsync targets', async () => {
    await withTempDir('gd-delete-safety-', async (tmp) => {
      const projectRoot = path.join(tmp, 'marketing');
      const folderOut = path.join(tmp, 'remote-folder');
      mkdirSync(path.join(projectRoot, 'dist'), { recursive: true });
      mkdirSync(folderOut, { recursive: true });
      writeProjectConfig(projectRoot, {
        version: 1,
        title: 'Marketing',
        siteUrl: 'https://gutendocs.com/',
        deploy: {
          live: { plugin: 'folder', options: { path: folderOut } },
          remote: { plugin: 'rsync', options: { host: 'example.invalid', path: '~/public_html/gutendocs.com' } },
        },
      });
      writeFileSync(path.join(projectRoot, 'dist', 'index.html'), '<html></html>\n', 'utf8');
      await createBuildManifest({ projectRoot, outputDir: path.join(projectRoot, 'dist') });

      await assert.rejects(
        () => verifyDeployDeleteSafety({ projectRoot, target: 'live', protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES }),
        (err) => err.code === 'DELETE_REQUIRES_PRIOR_STATE',
      );

      // Mismatched destinationKey fails closed
      const resolvedLive = await resolveDeployTarget({ projectRoot, target: 'live' });
      await writeDeployState({
        projectRoot,
        target: 'live',
        plugin: resolvedLive.plugin,
        destinationKey: 'folder:/different/destination',
        files: [{ path: 'install.sh', size: SAMPLE_SH.length, sha256: sha256(SAMPLE_SH) }],
      });
      await assert.rejects(
        () => verifyDeployDeleteSafety({ projectRoot, target: 'live', protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES }),
        (err) => err.code === 'DELETE_REQUIRES_PRIOR_STATE',
      );

      // Matching state blocks unexpected removal and allows exact scoped withdrawal
      await writeDeployState({
        projectRoot,
        target: 'live',
        plugin: resolvedLive.plugin,
        destinationKey: resolvedLive.destinationKey,
        files: [
          { path: 'index.html', size: 14, sha256: sha256(Buffer.from('<html></html>\n')) },
          { path: 'install.sh', size: SAMPLE_SH.length, sha256: sha256(SAMPLE_SH) },
          { path: 'install.ps1', size: SAMPLE_PS1.length, sha256: sha256(SAMPLE_PS1) },
        ],
      });
      await assert.rejects(
        () => verifyDeployDeleteSafety({ projectRoot, target: 'live', protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES }),
        (err) => err.code === 'DELETE_PROTECTED_PATH',
      );
      const allowedLive = await verifyDeployDeleteSafety({
        projectRoot,
        target: 'live',
        protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES,
        allowedWithdrawals: ['install.sh', 'install.ps1'],
      });
      assert.deepEqual(allowedLive.deletePaths, ['install.ps1', 'install.sh']);

      // rsync target also enforces delete safety without opening SSH
      const resolvedRsync = await resolveDeployTarget({ projectRoot, target: 'remote' });
      await writeDeployState({
        projectRoot,
        target: 'remote',
        plugin: resolvedRsync.plugin,
        destinationKey: resolvedRsync.destinationKey,
        files: [
          { path: 'index.html', size: 14, sha256: sha256(Buffer.from('<html></html>\n')) },
          { path: 'install.sh', size: SAMPLE_SH.length, sha256: sha256(SAMPLE_SH) },
        ],
      });
      await assert.rejects(
        () => verifyDeployDeleteSafety({ projectRoot, target: 'remote', protectedPaths: DEFAULT_PROTECTED_INSTALLER_FILES }),
        (err) => err.code === 'DELETE_PROTECTED_PATH',
      );
    });
  });
});

test('probeStaticEndpoints and probeSiteStaticInstallers verify GET, headers, bytes, uncached 404s, non-execution, and both installers', async () => {
  await withTempDir('gd-probe-sentinel-', async (tmp) => {
    const sentinelPath = path.join(tmp, 'must-not-exist');
    const safePayloadSh = Buffer.from(
      `#!/usr/bin/env bash\n{ main() { touch "${sentinelPath}"; }; main "$@"; }\n`,
      'utf8',
    );
    const filesMap = {
      '/install.sh': safePayloadSh,
      '/install.ps1': SAMPLE_PS1,
    };
    const expectedFiles = [
      { name: 'install.sh', expectedBytes: safePayloadSh },
      { name: 'install.ps1', expectedBytes: SAMPLE_PS1 },
    ];

    assert.deepEqual(buildDefaultNegativeProbePaths(['install.sh', 'install.ps1']), [
      'install.missing',
      'install',
      'install.sh/extra',
      'install.ps1/extra',
    ]);

    // 1. Passing rehearsal + method check + non-execution check
    const methods = [];
    await withHttpServer(createStaticInstallerHandler(filesMap, {}, methods), async (baseUrl) => {
      const res = await probeStaticEndpoints({ baseUrl, files: expectedFiles });
      assert.equal(res.ok, true);
      assert.equal(res.positive.length, 2);
      assert.equal(res.negative.length, 4);
      assert.equal(methods.every((m) => m.method === 'GET'), true);
      assert.equal(existsSync(sentinelPath), false, 'smoke probe must never execute fetched responses');

      await assert.rejects(
        () => probeStaticEndpoints({ baseUrl, files: expectedFiles, requireHttps: true }),
        /requires HTTPS/i,
      );
    });

    // 2. Failure matrix across both /install.sh and /install.ps1 plus negative paths
    const baseHeaders = {
      'content-type': EXPECTED_INSTALLER_CONTENT_TYPE,
      'x-content-type-options': EXPECTED_INSTALLER_XCTO,
      'cache-control': EXPECTED_INSTALLER_CACHE_CONTROL,
    };
    const tamperedSh = Buffer.from(safePayloadSh);
    tamperedSh[tamperedSh.length - 2] = tamperedSh[tamperedSh.length - 2] === 0x20 ? 0x21 : 0x20;
    const tamperedPs1 = Buffer.from(SAMPLE_PS1);
    tamperedPs1[tamperedPs1.length - 2] = tamperedPs1[tamperedPs1.length - 2] === 0x20 ? 0x21 : 0x20;

    const failureCases = [
      ['301 on /install.sh', { '/install.sh': { status: 301, headers: { location: '/install.sh/' } } }, /without redirect/i],
      ['302 on /install.sh', { '/install.sh': { status: 302, headers: { location: 'https://example.invalid/' } } }, /without redirect/i],
      ['303 on /install.ps1', { '/install.ps1': { status: 303, headers: { location: '/other' } } }, /without redirect/i],
      ['307 on /install.ps1', { '/install.ps1': { status: 307, headers: { location: '/other' } } }, /without redirect/i],
      ['308 on /install.sh', { '/install.sh': { status: 308, headers: { location: '/other' } } }, /without redirect/i],
      ['500 on /install.sh', { '/install.sh': { status: 500, headers: baseHeaders, body: 'err' } }, /got HTTP 500/i],
      ['503 on /install.ps1', { '/install.ps1': { status: 503, headers: baseHeaders, body: 'down' } }, /got HTTP 503/i],
      ['200 fallback on /install.missing', { '/install.missing': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' } }, /must return HTTP 404/i],
      ['200 fallback on /install.sh/extra', { '/install.sh/extra': { status: 200, headers: baseHeaders, body: safePayloadSh } }, /must return HTTP 404/i],
      ['200 fallback on /install.ps1/extra', { '/install.ps1/extra': { status: 200, headers: baseHeaders, body: SAMPLE_PS1 } }, /must return HTTP 404/i],
      ['200 fallback on /install', { '/install': { status: 200, headers: baseHeaders, body: safePayloadSh } }, /must return HTTP 404/i],
      ['302 redirect on /install', { '/install': { status: 302, headers: { location: '/install.sh' } } }, /HTTP 404 without redirect/i],
      ['500 on negative path', { '/install.missing': { status: 500, headers: { 'cache-control': 'no-store' }, body: 'err' } }, /must return HTTP 404, got HTTP 500/i],
      ['503 on negative path', { '/install.ps1/extra': { status: 503, headers: { 'cache-control': 'no-store' }, body: 'down' } }, /must return HTTP 404, got HTTP 503/i],
      ['cacheable 404 (no uncached directive)', { '/install.missing': { status: 404, headers: { 'cache-control': 'public, max-age=300' }, body: 'nf' } }, /without no-store, no-cache, or max-age=0/i],
      ['cacheable 404 (no-store + public + max-age)', { '/install.missing': { status: 404, headers: { 'cache-control': 'no-store, public, max-age=300' }, body: 'nf' } }, /cacheable Cache-Control/i],
      ['cacheable 404 (s-maxage=300)', { '/install.missing': { status: 404, headers: { 'cache-control': 'no-store, s-maxage=300' }, body: 'nf' } }, /cacheable Cache-Control/i],
      ['cacheable 404 (max-age=0, max-age=300)', { '/install.missing': { status: 404, headers: { 'cache-control': 'max-age=0, max-age=300' }, body: 'nf' } }, /without no-store|cacheable/i],
      ['missing Cache-Control on 404', { '/install.missing': { status: 404, headers: {}, body: 'nf' } }, /Missing Cache-Control/i],
      ['Content-Type without charset', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-type': 'text/plain' }, body: safePayloadSh } }, /Invalid Content-Type/i],
      ['Content-Type iso-8859-1 on /install.ps1', { '/install.ps1': { status: 200, headers: { ...baseHeaders, 'content-type': 'text/plain; charset=iso-8859-1' }, body: SAMPLE_PS1 } }, /Invalid Content-Type/i],
      ['wrong Content-Type text/html', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-type': 'text/html; charset=utf-8' }, body: safePayloadSh } }, /Invalid Content-Type/i],
      ['wrong Content-Type application/x-sh', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-type': 'application/x-sh' }, body: safePayloadSh } }, /Invalid Content-Type/i],
      ['missing nosniff', { '/install.sh': { status: 200, headers: { 'content-type': EXPECTED_INSTALLER_CONTENT_TYPE, 'cache-control': EXPECTED_INSTALLER_CACHE_CONTROL }, body: safePayloadSh } }, /X-Content-Type-Options/i],
      ['wrong nosniff on /install.ps1', { '/install.ps1': { status: 200, headers: { ...baseHeaders, 'x-content-type-options': 'allow' }, body: SAMPLE_PS1 } }, /X-Content-Type-Options/i],
      ['cacheable Cache-Control on /install.sh', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'cache-control': 'public, max-age=60' }, body: safePayloadSh } }, /Cache-Control/i],
      ['no-store + no-transform + max-age=60', { '/install.ps1': { status: 200, headers: { ...baseHeaders, 'cache-control': 'no-store, no-transform, max-age=60' }, body: SAMPLE_PS1 } }, /must not be cacheable/i],
      ['no-store missing no-transform', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'cache-control': 'no-store' }, body: safePayloadSh } }, /no-transform/i],
      ['attachment disposition', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-disposition': 'attachment; filename="install.sh"' }, body: safePayloadSh } }, /inline/i],
      ['gzip content-encoding', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-encoding': 'gzip' }, body: safePayloadSh } }, /Content-Encoding/i],
      ['br content-encoding on /install.ps1', { '/install.ps1': { status: 200, headers: { ...baseHeaders, 'content-encoding': 'br' }, body: SAMPLE_PS1 } }, /Content-Encoding/i],
      ['deflate content-encoding', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-encoding': 'deflate' }, body: safePayloadSh } }, /Content-Encoding/i],
      ['truncated body', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-length': String(safePayloadSh.length - 5) }, body: safePayloadSh.subarray(0, safePayloadSh.length - 5) } }, /mismatch/i],
      ['Content-Length header mismatch vs body (socket)', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-length': String(safePayloadSh.length + 5) }, body: safePayloadSh } }, /Content-Length mismatch|fetch failed|terminated/i],
      ['1-byte tampered /install.sh', { '/install.sh': { status: 200, headers: { ...baseHeaders, 'content-length': String(tamperedSh.length) }, body: tamperedSh } }, /SHA-256 mismatch/i],
      ['1-byte tampered /install.ps1', { '/install.ps1': { status: 200, headers: { ...baseHeaders, 'content-length': String(tamperedPs1.length) }, body: tamperedPs1 } }, /SHA-256 mismatch/i],
    ];

    const socketCases = failureCases.filter(([label]) => label.includes('(socket)'));
    const sharedCases = failureCases.filter(([label]) => !label.includes('(socket)'));
    let activeHandler = createStaticInstallerHandler(filesMap);
    await withHttpServer((req, res) => activeHandler(req, res), async (baseUrl) => {
      for (const [label, overrides, pattern] of sharedCases) {
        activeHandler = createStaticInstallerHandler(filesMap, overrides);
        await assert.rejects(
          () => probeStaticEndpoints({ baseUrl, files: expectedFiles }),
          pattern,
          `expected failure for ${label}`,
        );
      }
    });
    for (const [label, overrides, pattern] of socketCases) {
      const baseHandler = createStaticInstallerHandler(filesMap, overrides);
      await withHttpServer(
        (req, res) => {
          const origEnd = res.end.bind(res);
          res.end = (chunk, encodingOrCb, maybeCb) => {
            const closeSocket = () => {
              res.socket?.end();
            };
            if (typeof encodingOrCb === 'function') {
              return origEnd(chunk, () => {
                encodingOrCb();
                closeSocket();
              });
            }
            if (typeof maybeCb === 'function') {
              return origEnd(chunk, encodingOrCb, () => {
                maybeCb();
                closeSocket();
              });
            }
            if (encodingOrCb !== undefined) {
              return origEnd(chunk, encodingOrCb, closeSocket);
            }
            return origEnd(chunk, closeSocket);
          };
          baseHandler(req, res);
        },
        async (baseUrl) => {
          await assert.rejects(
            () => probeStaticEndpoints({ baseUrl, files: expectedFiles }),
            pattern,
            `expected failure for ${label}`,
          );
        },
      );
    }

    // 3. Direct Content-Length header mismatch check (decoupled from undici socket framing)
    await assert.rejects(
      () =>
        probeStaticEndpoints({
          baseUrl: 'https://gutendocs.com/',
          files: expectedFiles,
          requireHttps: true,
          fetchImpl: async (url) => {
            if (url.endsWith('/install.sh')) {
              return new Response(safePayloadSh, {
                status: 200,
                headers: {
                  ...baseHeaders,
                  'content-length': String(safePayloadSh.length + 5),
                },
              });
            }
            return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } });
          },
        }),
      /Content-Length mismatch/i,
    );

    // 4. probeSiteStaticInstallers convenience wrapper
    const marketingRoot = path.join(tmp, 'marketing');
    mkdirSync(path.join(marketingRoot, 'static'), { recursive: true });
    writeProjectConfig(marketingRoot, {
      version: 1,
      title: 'Marketing',
      siteUrl: 'https://gutendocs.com/',
      staticFiles: ['install.sh', 'install.ps1'],
    });
    writeFileSync(path.join(marketingRoot, 'static', 'install.sh'), safePayloadSh);
    writeFileSync(path.join(marketingRoot, 'static', 'install.ps1'), SAMPLE_PS1);
    await withHttpServer(createStaticInstallerHandler(filesMap), async (baseUrl) => {
      const result = await probeSiteStaticInstallers({ marketingRoot, baseUrl });
      assert.equal(result.ok, true);
      assert.equal(result.positive.length, 2);
      assert.equal(result.negative.length, 4);
    });
  });
});

test(
  'bin/deploy enforces build-first ordering, static guard, --delete safety, and static installer HTTP smoke checks',
  { skip: !HAS_BIN_DIR },
  async (t) => {
    const cliPath = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
    const makeSites = (tmp, { marketingStatic = ['install.sh', 'install.ps1'], writeDist = true } = {}) => {
      const sitesRoot = path.join(tmp, 'sites');
      const marketingDir = path.join(sitesRoot, 'public-docs', 'marketing');
      const docsDir = path.join(sitesRoot, 'public-docs', 'docs');
      const remoteMkt = path.join(tmp, 'remote-mkt');
      const remoteDocs = path.join(tmp, 'remote-docs');
      mkdirSync(path.join(marketingDir, 'static'), { recursive: true });
      mkdirSync(remoteMkt, { recursive: true });
      mkdirSync(remoteDocs, { recursive: true });
      writeProjectConfig(marketingDir, {
        version: 1,
        title: 'Gutendocs',
        siteUrl: 'https://gutendocs.com/',
        ...(marketingStatic.length > 0 ? { staticFiles: marketingStatic } : {}),
        deploy: { live: { plugin: 'folder', options: { path: remoteMkt } } },
      });
      writeProjectConfig(docsDir, {
        version: 1,
        title: 'Gutendocs Docs',
        siteUrl: 'https://docs.gutendocs.com/',
        deploy: { live: { plugin: 'folder', options: { path: remoteDocs } } },
      });
      writeFileSync(path.join(marketingDir, 'static', 'install.sh'), SAMPLE_SH);
      writeFileSync(path.join(marketingDir, 'static', 'install.ps1'), SAMPLE_PS1);
      if (writeDist) {
        mkdirSync(path.join(marketingDir, 'dist'), { recursive: true });
        mkdirSync(path.join(docsDir, 'dist'), { recursive: true });
        writeFileSync(path.join(marketingDir, 'dist', 'index.html'), '<html></html>\n', 'utf8');
        if (marketingStatic.includes('install.sh')) writeFileSync(path.join(marketingDir, 'dist', 'install.sh'), SAMPLE_SH);
        if (marketingStatic.includes('install.ps1')) writeFileSync(path.join(marketingDir, 'dist', 'install.ps1'), SAMPLE_PS1);
        writeFileSync(path.join(docsDir, 'dist', 'index.html'), '<html></html>\n', 'utf8');
      }
      return { sitesRoot, marketingDir, docsDir, remoteMkt, remoteDocs };
    };

    const mktRoutes = {
      '/': '<!doctype html><html><body>Gutendocs <a href="licensing/">Licensing</a><link rel="stylesheet" href="assets/a.css"></body></html>',
      '/licensing/': '<!doctype html><html><body>Business Source License 1.1</body></html>',
      '/assets/a.css': 'body{}',
      '/pagefind/pagefind.js': 'export {};',
      '/pagefind/pagefind-entry.json': JSON.stringify({ languages: { en: { page_count: 2 } } }),
    };
    const docsRoutes = {
      '/': '<!doctype html><html><body>Gutendocs <a href="getting-started/first-build/">First build</a><link rel="stylesheet" href="assets/a.css"></body></html>',
      '/getting-started/first-build/': '<!doctype html><html><body>Your first build</body></html>',
      '/assets/a.css': 'body{}',
      '/pagefind/pagefind.js': 'export {};',
      '/pagefind/pagefind-entry.json': JSON.stringify({ languages: { en: { page_count: 10 } } }),
    };

    await t.test('default flow builds both sites first, passes static guard, and deploys both with --skip-build', async () => {
      await withTempDir('gd-deploy-default-', async (tmp) => {
        const { sitesRoot, marketingDir, docsDir } = makeSites(tmp, { writeDist: false });
        const shim = createNodePassthroughShim(tmp, { simulateBuild: true });
        const res = spawnSync(DEPLOY_SCRIPT, ['--dry-run'], {
          cwd: REPO_ROOT,
          env: shim.env({ GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot }),
          encoding: 'utf8',
        });
        assert.equal(res.status, 0, res.stderr);
        assert.match(res.stdout, /OK static guard \(install\.sh, install\.ps1\)/);
        assert.deepEqual(shim.readCalls(), [
          { cwd: marketingDir, args: [cliPath, 'build'] },
          { cwd: docsDir, args: [cliPath, 'build'] },
          { cwd: marketingDir, args: [cliPath, 'deploy', 'live', '--skip-build', '--dry-run'] },
          { cwd: docsDir, args: [cliPath, 'deploy', 'live', '--skip-build', '--dry-run'] },
        ]);
      });
    });

    await t.test('digest mismatch stops before any deploy invocation', async () => {
      await withTempDir('gd-deploy-mismatch-', async (tmp) => {
        const { sitesRoot, marketingDir, docsDir } = makeSites(tmp);
        writeFileSync(path.join(marketingDir, 'dist', 'install.sh'), '#!/usr/bin/env bash\necho bad\n', 'utf8');
        await createBuildManifest({ projectRoot: marketingDir, outputDir: path.join(marketingDir, 'dist') });
        await createBuildManifest({ projectRoot: docsDir, outputDir: path.join(docsDir, 'dist') });

        const shim = createNodePassthroughShim(tmp);
        const res = spawnSync(DEPLOY_SCRIPT, ['--dry-run', '--skip-build'], {
          cwd: REPO_ROOT,
          env: shim.env({ GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot }),
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, /STATIC_DIGEST_MISMATCH|digest mismatch/i);
        assert.equal(shim.readCalls().length, 0);
      });
    });

    await t.test('--delete blocks unexpected installer removal and allows explicit scoped withdrawal', async () => {
      await withTempDir('gd-deploy-delete-', async (tmp) => {
        const { sitesRoot, marketingDir, docsDir } = makeSites(tmp, { marketingStatic: [] });
        await createBuildManifest({ projectRoot: marketingDir, outputDir: path.join(marketingDir, 'dist') });
        await createBuildManifest({ projectRoot: docsDir, outputDir: path.join(docsDir, 'dist') });

        const resolvedMkt = await resolveDeployTarget({ projectRoot: marketingDir, target: 'live' });
        const resolvedDocs = await resolveDeployTarget({ projectRoot: docsDir, target: 'live' });
        await writeDeployState({
          projectRoot: marketingDir,
          target: 'live',
          plugin: resolvedMkt.plugin,
          destinationKey: resolvedMkt.destinationKey,
          files: [
            { path: 'index.html', size: 14, sha256: sha256(Buffer.from('<html></html>\n')) },
            { path: 'install.sh', size: SAMPLE_SH.length, sha256: sha256(SAMPLE_SH) },
            { path: 'install.ps1', size: SAMPLE_PS1.length, sha256: sha256(SAMPLE_PS1) },
          ],
        });
        await writeDeployState({
          projectRoot: docsDir,
          target: 'live',
          plugin: resolvedDocs.plugin,
          destinationKey: resolvedDocs.destinationKey,
          files: [{ path: 'index.html', size: 14, sha256: sha256(Buffer.from('<html></html>\n')) }],
        });

        const shim = createNodePassthroughShim(tmp);
        const blocked = spawnSync(DEPLOY_SCRIPT, ['--dry-run', '--skip-build', '--delete'], {
          cwd: REPO_ROOT,
          env: shim.env({ GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot }),
          encoding: 'utf8',
        });
        assert.notEqual(blocked.status, 0);
        assert.match(blocked.stderr, /unexpected deletion|DELETE_PROTECTED_PATH/i);
        assert.equal(shim.readCalls().length, 0);

        shim.resetLog();
        const allowed = spawnSync(DEPLOY_SCRIPT, ['--dry-run', '--skip-build', '--delete'], {
          cwd: REPO_ROOT,
          env: shim.env({
            GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
            GUTENDOCS_ALLOW_SCOPED_DELETE: 'install.sh,install.ps1',
          }),
          encoding: 'utf8',
        });
        assert.equal(allowed.status, 0, allowed.stderr);
        assert.match(allowed.stdout, /OK delete guard \(marketing=2 planned, docs=0 planned\)/);
        assert.deepEqual(shim.readCalls(), [
          { cwd: marketingDir, args: [cliPath, 'deploy', 'live', '--skip-build', '--dry-run', '--delete'] },
          { cwd: docsDir, args: [cliPath, 'deploy', 'live', '--skip-build', '--dry-run', '--delete'] },
        ]);
      });
    });

    await t.test('non-dry-run smoke checks verify deploy calls, docs 404 isolation, and fail on tampered bytes, bad headers, redirects, and 5xx', async () => {
      await withTempDir('gd-deploy-smoke-', async (tmp) => {
        const { sitesRoot, marketingDir, docsDir } = makeSites(tmp);
        await createBuildManifest({ projectRoot: marketingDir, outputDir: path.join(marketingDir, 'dist') });
        await createBuildManifest({ projectRoot: docsDir, outputDir: path.join(docsDir, 'dist') });
        const shim = createNodePassthroughShim(tmp);

        const makeDocsHandler = () => (req, res) => {
          const pathname = (req.url || '/').split('?')[0];
          if (Object.prototype.hasOwnProperty.call(docsRoutes, pathname)) {
            res.writeHead(200);
            res.end(docsRoutes[pathname]);
            return;
          }
          res.writeHead(404, { 'cache-control': 'no-store' });
          res.end('Not Found');
        };
        const makeMktHandler = (overrides = {}) => {
          const installerHandler = createStaticInstallerHandler(
            { '/install.sh': SAMPLE_SH, '/install.ps1': SAMPLE_PS1 },
            overrides,
          );
          return (req, res) => {
            const pathname = (req.url || '/').split('?')[0];
            if (Object.prototype.hasOwnProperty.call(mktRoutes, pathname)) {
              res.writeHead(200);
              res.end(mktRoutes[pathname]);
              return;
            }
            installerHandler(req, res);
          };
        };

        await withHttpServer(makeDocsHandler(), async (docsUrl) => {
          await withHttpServer(makeMktHandler(), async (mktUrl) => {
            shim.resetLog();
            const liveOk = await runCommandAsync(DEPLOY_SCRIPT, ['--skip-build'], {
              cwd: REPO_ROOT,
              env: shim.env({
                GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                GUTENDOCS_SMOKE_MARKETING_URL: mktUrl,
                GUTENDOCS_SMOKE_DOCS_URL: docsUrl,
              }),
            });
            assert.equal(liveOk.status, 0, liveOk.stderr);
            assert.match(liveOk.stdout, /OK installers \(install\.sh, install\.ps1; 4 negative probes returned 404\)/);
            assert.match(liveOk.stdout, /OK docs isolation \(install\.sh, install\.ps1 returned uncached 404\)/);
            assert.deepEqual(shim.readCalls(), [
              { cwd: marketingDir, args: [cliPath, 'deploy', 'live', '--skip-build'] },
              { cwd: docsDir, args: [cliPath, 'deploy', 'live', '--skip-build'] },
            ]);

            const wrongSh = Buffer.from('#!/usr/bin/env bash\necho wrong\n', 'utf8');
            const smokeFailureCases = [
              ...[
                ['docs leaks install.sh 200', '/install.sh', 200, { 'content-type': 'text/plain; charset=utf-8' }, SAMPLE_SH, /must return HTTP 404/i],
                ['docs leaks install.ps1 200', '/install.ps1', 200, { 'content-type': 'text/plain; charset=utf-8' }, SAMPLE_PS1, /must return HTTP 404/i],
                ['docs cacheable 404 on install.sh', '/install.sh', 404, { 'cache-control': 'public, max-age=300' }, 'Not Found', /cache-control|uncached|no-store/i],
              ].map(([label, pathKey, status, headers, body, pattern]) => async (idx) => {
                const badDocsHandler = (req, res) => {
                  const pathname = (req.url || '/').split('?')[0];
                  if (pathname === pathKey) {
                    res.writeHead(status, headers);
                    res.end(body);
                    return;
                  }
                  if (Object.prototype.hasOwnProperty.call(docsRoutes, pathname)) {
                    res.writeHead(200);
                    res.end(docsRoutes[pathname]);
                    return;
                  }
                  res.writeHead(404, { 'cache-control': 'no-store' });
                  res.end('Not Found');
                };
                await withHttpServer(badDocsHandler, async (badDocsUrl) => {
                  const liveBadDocs = await runCommandAsync(DEPLOY_SCRIPT, ['--skip-build'], {
                    cwd: REPO_ROOT,
                    env: shim.env({
                      SHIM_LOG: path.join(tmp, `smoke-fail-${idx}.log`),
                      GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                      GUTENDOCS_SMOKE_MARKETING_URL: mktUrl,
                      GUTENDOCS_SMOKE_DOCS_URL: badDocsUrl,
                    }),
                  });
                  assert.notEqual(liveBadDocs.status, 0, `expected bin/deploy failure for ${label}`);
                  assert.match(liveBadDocs.stderr, pattern, `diagnostic mismatch for ${label}`);
                });
              }),
              ...[
                ['tampered body', { '/install.sh': { status: 200, headers: { 'content-type': EXPECTED_INSTALLER_CONTENT_TYPE, 'x-content-type-options': EXPECTED_INSTALLER_XCTO, 'cache-control': EXPECTED_INSTALLER_CACHE_CONTROL, 'content-length': String(wrongSh.length) }, body: wrongSh } }, /mismatch/i],
                ['bad Content-Type', { '/install.ps1': { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': EXPECTED_INSTALLER_XCTO, 'cache-control': EXPECTED_INSTALLER_CACHE_CONTROL, 'content-length': String(SAMPLE_PS1.length) }, body: SAMPLE_PS1 } }, /Invalid Content-Type/i],
                ['302 redirect', { '/install.sh': { status: 302, headers: { location: '/install.sh/' } } }, /without redirect/i],
                ['503 outage', { '/install.ps1': { status: 503, headers: { 'cache-control': 'no-store' }, body: 'down' } }, /got HTTP 503/i],
                ['200 on missing sibling', { '/install.missing': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' } }, /must return HTTP 404/i],
              ].map(([label, overrides, pattern]) => async (idx) => {
                await withHttpServer(makeMktHandler(overrides), async (badMktUrl) => {
                  const liveBad = await runCommandAsync(DEPLOY_SCRIPT, ['--skip-build'], {
                    cwd: REPO_ROOT,
                    env: shim.env({
                      SHIM_LOG: path.join(tmp, `smoke-fail-${idx}.log`),
                      GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                      GUTENDOCS_SMOKE_MARKETING_URL: badMktUrl,
                      GUTENDOCS_SMOKE_DOCS_URL: docsUrl,
                    }),
                  });
                  assert.notEqual(liveBad.status, 0, `expected bin/deploy failure for ${label}`);
                  assert.match(liveBad.stderr, pattern, `diagnostic mismatch for ${label}`);
                });
              }),
            ];

            await runPool(smokeFailureCases, 4, (fn, idx) => fn(idx));
          });
        });
      });
    });

    // Confirm bin/deploy defaults to requireHttps: !overrideUrlRaw when no test URL override is passed.
    const deploySrc = readFileSync(DEPLOY_SCRIPT, 'utf8');
    assert.match(deploySrc, /requireHttps:\s*!overrideUrlRaw/);

    await t.test('bin/deploy rejects GUTENDOCS_SMOKE_STATIC_DIR when marketing staticFiles is empty', async () => {
      await withTempDir('gd-deploy-smoke-empty-', async (tmp) => {
        const { sitesRoot, marketingDir, docsDir } = makeSites(tmp, { marketingStatic: [] });
        await createBuildManifest({ projectRoot: marketingDir, outputDir: path.join(marketingDir, 'dist') });
        await createBuildManifest({ projectRoot: docsDir, outputDir: path.join(docsDir, 'dist') });
        const shim = createNodePassthroughShim(tmp);
        const makeBasicHandler = (routes) => (req, res) => {
          const pathname = (req.url || '/').split('?')[0];
          if (Object.prototype.hasOwnProperty.call(routes, pathname)) {
            res.writeHead(200);
            res.end(routes[pathname]);
            return;
          }
          res.writeHead(404, { 'cache-control': 'no-store' });
          res.end('Not Found');
        };
        await withHttpServer(makeBasicHandler(mktRoutes), async (mktUrl) => {
          await withHttpServer(makeBasicHandler(docsRoutes), async (docsUrl) => {
            const res = await runCommandAsync(DEPLOY_SCRIPT, ['--skip-build'], {
              cwd: REPO_ROOT,
              env: shim.env({
                GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                GUTENDOCS_SMOKE_MARKETING_URL: mktUrl,
                GUTENDOCS_SMOKE_DOCS_URL: docsUrl,
                GUTENDOCS_SMOKE_STATIC_DIR: path.join(marketingDir, 'static'),
              }),
            });
            assert.notEqual(res.status, 0);
            assert.match(res.stderr, /configures no "?staticFiles"?/i);
          });
        });
      });
    });
  },
);

test('probeStaticAbsence enforces uncached 404 isolation and rejects 200, redirect, cacheable 404, and invalid names', async () => {
  await withHttpServer(
    (req, res) => {
      const p = (req.url || '/').split('?')[0];
      if (p === '/leak.sh') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('leaked');
        return;
      }
      if (p === '/redir.sh') {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
        return;
      }
      if (p === '/cached404.sh') {
        res.writeHead(404, { 'cache-control': 'public, max-age=60' });
        res.end('Not Found');
        return;
      }
      if (p === '/nocachehdr.sh') {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(404, { 'cache-control': 'no-store' });
      res.end('Not Found');
    },
    async (baseUrl) => {
      const ok = await probeStaticAbsence({ baseUrl, fileNames: ['install.sh', 'install.ps1'] });
      assert.equal(ok.ok, true);
      assert.deepEqual(ok.absent.map((a) => a.path), ['install.sh', 'install.ps1']);

      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: ['leak.sh'] }), /HTTP 404/);
      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: ['redir.sh'] }), /without redirect/i);
      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: ['cached404.sh'] }), /cache-control|uncached|no-store/i);
      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: ['nocachehdr.sh'] }), /cache-control|uncached|no-store/i);
      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: [] }), /non-empty/i);
      await assert.rejects(() => probeStaticAbsence({ baseUrl, fileNames: ['../escape.sh'] }), /Invalid fileNames/i);
    },
  );
});

test('verifyStaticDeliveryGuard rejects NATIVE_HTACCESS_FORBIDDEN and probeSiteStaticInstallers rejects empty staticFiles with sourceDir', async () => {
  await withTempDir('gd-guard-htaccess-', async (tmp) => {
    const marketingRoot = path.join(tmp, 'marketing');
    const outDir = path.join(tmp, 'out');
    mkdirSync(path.join(marketingRoot, 'static'), { recursive: true });
    mkdirSync(path.join(marketingRoot, 'dist'), { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(marketingRoot, 'static', 'install.sh'), SAMPLE_SH);
    writeFileSync(path.join(marketingRoot, 'static', 'install.ps1'), SAMPLE_PS1);
    writeFileSync(path.join(marketingRoot, 'dist', 'install.sh'), SAMPLE_SH);
    writeFileSync(path.join(marketingRoot, 'dist', 'install.ps1'), SAMPLE_PS1);
    writeProjectConfig(marketingRoot, {
      version: 1,
      title: 'Marketing',
      siteUrl: 'https://gutendocs.com/',
      staticFiles: ['install.sh', 'install.ps1'],
      deploy: { live: { plugin: 'folder', redirects: 'htaccess', options: { path: outDir } } },
    });
    await createBuildManifest({ projectRoot: marketingRoot, outputDir: path.join(marketingRoot, 'dist') });

    await assert.rejects(
      () => verifyStaticDeliveryGuard({ marketingRoot, docsRoot: null, target: 'live' }),
      (err) => err.code === 'NATIVE_HTACCESS_FORBIDDEN',
    );

    // Empty staticFiles with explicit sourceDir fails closed with STATIC_SMOKE_MISCONFIGURED.
    const emptyRoot = path.join(tmp, 'marketing-empty');
    writeProjectConfig(emptyRoot, {
      version: 1,
      title: 'Marketing',
      siteUrl: 'https://gutendocs.com/',
      deploy: { live: { plugin: 'folder', options: { path: outDir } } },
    });
    await assert.rejects(
      () =>
        probeSiteStaticInstallers({
          marketingRoot: emptyRoot,
          baseUrl: 'http://127.0.0.1:1/',
          sourceDir: path.join(marketingRoot, 'static'),
        }),
      (err) => err.code === 'STATIC_SMOKE_MISCONFIGURED',
    );
  });
});
