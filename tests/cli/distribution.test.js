import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCliVersion } from '../../src/cli/version.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PACKAGE_VERSION = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const UNEXPANDED_VERSION = PACKAGE_VERSION === '0.0.0' ? '0.0.0 (revision unknown)' : PACKAGE_VERSION;
const SYNC_SCRIPT = path.join(REPO_ROOT, 'bin', 'sync-public');
const EXPECTED_GITATTRIBUTES = 'src/cli/public-revision.txt export-subst\n';
const EXPECTED_PLACEHOLDER = '$Format:%H$\n';
const FORBIDDEN_ROOTS = [
  'internal-docs',
  '.paseo',
  'AGENTS.md',
  'CLAUDE.md',
  'paseo.json',
  '.githooks',
  'bin',
  '.gutendocs',
  '.git',
  'pro',
  'enterprise',
  'CHANGELOG.md',
];

function offlineEnv(extra = {}) {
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
    ...extra,
  };
}

function runSync(args, { cwd = REPO_ROOT, env = offlineEnv() } = {}) {
  return spawnSync('bash', [path.join(cwd, 'bin', 'sync-public'), ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (absDir, prefix) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(rel);
      if (entry.isDirectory()) walk(path.join(absDir, entry.name), rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

function assertCleanPublicTree(rootDir, expectedRevisionContent) {
  assert.equal(readFileSync(path.join(rootDir, '.gitattributes'), 'utf8'), EXPECTED_GITATTRIBUTES);
  assert.equal(readFileSync(path.join(rootDir, 'src', 'cli', 'public-revision.txt'), 'utf8'), expectedRevisionContent);

  for (const required of [
    'README.md',
    'LICENSE',
    'skills/gutendocs/SKILL.md',
    'src/cli/index.js',
    'package.json',
    'package-lock.json',
  ]) {
    const full = path.join(rootDir, ...required.split('/'));
    const stat = lstatSync(full);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, `expected non-empty regular file ${required}`);
  }
  assert.ok((lstatSync(path.join(rootDir, 'src', 'cli', 'index.js')).mode & 0o111) !== 0);

  for (const forbidden of FORBIDDEN_ROOTS) {
    assert.equal(existsSync(path.join(rootDir, forbidden)), false, `forbidden root path leaked: ${forbidden}`);
  }

  const allPaths = listFilesRecursive(rootDir);
  const phpLeaks = allPaths.filter(
    (p) =>
      /\.php$/i.test(p) &&
      !p.startsWith('src/wp-bridge/') &&
      !/^public-docs\/[^/]+\/(?:themes|blocks)\//.test(p),
  );
  assert.deepEqual(
    phpLeaks,
    [],
    'no PHP files allowed outside src/wp-bridge/ or site themes/blocks under public-docs/',
  );

  const secretLeaks = allPaths.filter((p) => {
    const base = path.posix.basename(p);
    return (
      base === '.env' ||
      (base.startsWith('.env.') && base !== '.env.example') ||
      base === '.npmrc' ||
      /\.(?:key|pem|p12|pfx)$/i.test(base) ||
      base === 'id_rsa' ||
      base === 'id_ed25519'
    );
  });
  assert.deepEqual(secretLeaks, [], 'no sensitive files allowed in public export');
}

function makeTempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function extractArchiveTo(repoDir, ref, destDir) {
  mkdirSync(destDir, { recursive: true });
  const tarBuf = execFileSync('git', ['-C', repoDir, 'archive', '--format=tar', ref], {
    env: offlineEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', destDir], {
    input: tarBuf,
    env: offlineEnv(),
  });
}

test('bin/sync-public --check passes offline without SSH', () => {
  const res = runSync(['--check']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /sync-public check passed/);
});

test('bin/sync-public --export-dir materializes verified markers and rejects invalid targets', () => {
  const tmp = makeTempDir('gutendocs-export-dir-');
  try {
    const nonExistent = path.join(tmp, 'new-export');
    const res1 = runSync(['--export-dir', nonExistent, 'HEAD']);
    assert.equal(res1.status, 0, res1.stderr);
    assertCleanPublicTree(nonExistent, EXPECTED_PLACEHOLDER);
    assert.equal(resolveCliVersion({ packageRoot: nonExistent }), UNEXPANDED_VERSION);

    const emptyDir = path.join(tmp, 'empty-export');
    mkdirSync(emptyDir);
    const res2 = runSync(['--export-dir', emptyDir, 'HEAD']);
    assert.equal(res2.status, 0, res2.stderr);
    assertCleanPublicTree(emptyDir, EXPECTED_PLACEHOLDER);

    const nonEmptyDir = path.join(tmp, 'non-empty');
    mkdirSync(nonEmptyDir);
    writeFileSync(path.join(nonEmptyDir, 'keep.txt'), 'occupied\n', 'utf8');
    const resNonEmpty = runSync(['--export-dir', nonEmptyDir, 'HEAD']);
    assert.notEqual(resNonEmpty.status, 0);
    assert.match(resNonEmpty.stderr, /not empty/i);

    const regularFile = path.join(tmp, 'file-target');
    writeFileSync(regularFile, 'not a dir\n', 'utf8');
    const resFile = runSync(['--export-dir', regularFile, 'HEAD']);
    assert.notEqual(resFile.status, 0);
    assert.match(resFile.stderr, /not a directory/i);

    const symlinkToEmpty = path.join(tmp, 'link-to-empty');
    const targetForLink = path.join(tmp, 'link-target-empty');
    mkdirSync(targetForLink);
    symlinkSync(targetForLink, symlinkToEmpty);
    const resSymlink = runSync(['--export-dir', symlinkToEmpty, 'HEAD']);
    assert.notEqual(resSymlink.status, 0);
    assert.match(resSymlink.stderr, /symlink/i);

    const danglingLink = path.join(tmp, 'dangling-link');
    symlinkSync(path.join(tmp, 'does-not-exist'), danglingLink);
    const resDangling = runSync(['--export-dir', danglingLink, 'HEAD']);
    assert.notEqual(resDangling.status, 0);
    assert.match(resDangling.stderr, /symlink/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bin/sync-public syncs to local bare repo with export-subst commit expansion and idempotency', () => {
  const tmp = makeTempDir('gutendocs-bare-sync-');
  try {
    const bareRepo = path.join(tmp, 'public-bare.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { env: offlineEnv() });

    const syncEnv = offlineEnv({
      GUTENDOCS_PUBLIC_REMOTE: bareRepo,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'committer@example.invalid',
    });

    const initialDryRun = runSync(['--dry-run', 'HEAD'], { env: syncEnv });
    assert.equal(initialDryRun.status, 0, initialDryRun.stderr);
    assert.match(initialDryRun.stdout, /initial sync would push/);
    const headsAfterDryRun = execFileSync('git', ['-C', bareRepo, 'for-each-ref', 'refs/heads'], {
      env: offlineEnv(),
      encoding: 'utf8',
    }).trim();
    assert.equal(headsAfterDryRun, '', '--dry-run must not push refs to bare remote');

    const firstSync = runSync(['HEAD'], { env: syncEnv });
    assert.equal(firstSync.status, 0, firstSync.stderr);

    const publicSha = execFileSync('git', ['-C', bareRepo, 'rev-parse', 'main'], {
      env: offlineEnv(),
      encoding: 'utf8',
    }).trim();
    assert.match(publicSha, /^[0-9a-f]{40}$/);

    const commitArchive = path.join(tmp, 'archive-commit');
    extractArchiveTo(bareRepo, 'main', commitArchive);
    assertCleanPublicTree(commitArchive, `${publicSha}\n`);
    assert.equal(
      resolveCliVersion({ packageRoot: commitArchive }),
      `${PACKAGE_VERSION} (github PressWOW/gutendocs#${publicSha})`,
    );

    const treeArchive = path.join(tmp, 'archive-tree');
    extractArchiveTo(bareRepo, 'main^{tree}', treeArchive);
    assertCleanPublicTree(treeArchive, EXPECTED_PLACEHOLDER);
    assert.equal(resolveCliVersion({ packageRoot: treeArchive }), UNEXPANDED_VERSION);

    const cleanDryRun = runSync(['--dry-run', 'HEAD'], { env: syncEnv });
    assert.equal(cleanDryRun.status, 0, cleanDryRun.stderr);
    assert.match(cleanDryRun.stdout, /already up to date/);

    const secondSync = runSync(['HEAD'], { env: syncEnv });
    assert.equal(secondSync.status, 0, secondSync.stderr);
    assert.match(secondSync.stdout, /already up to date/);
    const publicShaAfter = execFileSync('git', ['-C', bareRepo, 'rev-parse', 'main'], {
      env: offlineEnv(),
      encoding: 'utf8',
    }).trim();
    assert.equal(publicShaAfter, publicSha);

    const tag = `v${PACKAGE_VERSION}`;
    const publicGit = (...args) => execFileSync('git', ['-C', bareRepo, ...args], {
      env: offlineEnv(), encoding: 'utf8',
    }).trim();
    assert.equal(publicGit('tag', '--list'), '');
    for (let attempt = 0; attempt < 2; attempt++) {
      const tagged = runSync(['--tag', tag, 'HEAD'], { env: syncEnv });
      assert.equal(tagged.status, 0, tagged.stderr);
      assert.equal(publicGit('cat-file', '-t', tag), 'tag');
      assert.equal(publicGit('rev-parse', `${tag}^{commit}`), publicSha);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bin/sync-public verifies two-revision rollback provenance and rejects collisions, symlink parents, and leaks', () => {
  const tmp = makeTempDir('gutendocs-collision-repo-');
  try {
    const tempRepo = path.join(tmp, 'repo');
    extractArchiveTo(REPO_ROOT, 'HEAD', tempRepo);

    // Overlay live worktree Track 2 files so we exercise the exact script under test
    copyFileSync(SYNC_SCRIPT, path.join(tempRepo, 'bin', 'sync-public'));
    chmodSync(path.join(tempRepo, 'bin', 'sync-public'), 0o755);
    copyFileSync(path.join(REPO_ROOT, 'LICENSE'), path.join(tempRepo, 'LICENSE'));
    copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(tempRepo, 'package.json'));
    copyFileSync(path.join(REPO_ROOT, 'package-lock.json'), path.join(tempRepo, 'package-lock.json'));

    const gitEnv = offlineEnv({
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'committer@example.invalid',
    });

    execFileSync('git', ['init', '-b', 'main', tempRepo], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'add', '-A'], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'commit', '--quiet', '-m', 'Baseline'], { env: gitEnv });

    const baseline = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.equal(baseline.status, 0, baseline.stderr);

    // 0. Two-revision public sync and rollback provenance check
    const tempBare = path.join(tmp, 'rollback-bare.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', tempBare], { env: gitEnv });
    const tempSyncEnv = { ...gitEnv, GUTENDOCS_PUBLIC_REMOTE: tempBare };

    const syncV1 = runSync(['HEAD'], { cwd: tempRepo, env: tempSyncEnv });
    assert.equal(syncV1.status, 0, syncV1.stderr);
    const sha1 = execFileSync('git', ['-C', tempBare, 'rev-parse', 'main'], { env: gitEnv, encoding: 'utf8' }).trim();
    assert.match(sha1, /^[0-9a-f]{40}$/);

    const readmePath = path.join(tempRepo, 'README.md');
    writeFileSync(readmePath, `${readFileSync(readmePath, 'utf8')}\n<!-- rollback test -->\n`, 'utf8');
    execFileSync('git', ['-C', tempRepo, 'add', 'README.md'], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'commit', '--quiet', '-m', 'Second revision'], { env: gitEnv });

    const syncV2 = runSync(['HEAD'], { cwd: tempRepo, env: tempSyncEnv });
    assert.equal(syncV2.status, 0, syncV2.stderr);
    const sha2 = execFileSync('git', ['-C', tempBare, 'rev-parse', 'main'], { env: gitEnv, encoding: 'utf8' }).trim();
    assert.match(sha2, /^[0-9a-f]{40}$/);
    assert.notEqual(sha2, sha1);

    const rev1Archive = path.join(tmp, 'rollback-archive-1');
    const rev2Archive = path.join(tmp, 'rollback-archive-2');
    extractArchiveTo(tempBare, sha1, rev1Archive);
    extractArchiveTo(tempBare, 'main', rev2Archive);
    assert.equal(resolveCliVersion({ packageRoot: rev1Archive }), `${PACKAGE_VERSION} (github PressWOW/gutendocs#${sha1})`);
    assert.equal(resolveCliVersion({ packageRoot: rev2Archive }), `${PACKAGE_VERSION} (github PressWOW/gutendocs#${sha2})`);

    execFileSync('git', ['-C', tempRepo, 'reset', '--hard', '--quiet', 'HEAD~1'], { env: gitEnv });

    // 1. .gitattributes collision (working tree + committed ref + dangling symlink)
    writeFileSync(path.join(tempRepo, '.gitattributes'), '* text=auto\n', 'utf8');
    const gaWt = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(gaWt.status, 0);
    assert.match(gaWt.stderr, /\.gitattributes/);

    execFileSync('git', ['-C', tempRepo, 'add', '.gitattributes'], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'commit', '--quiet', '-m', 'Add .gitattributes'], { env: gitEnv });
    const gaRef = runSync(['--check', 'HEAD'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(gaRef.status, 0);
    assert.match(gaRef.stderr, /\.gitattributes/);

    execFileSync('git', ['-C', tempRepo, 'reset', '--hard', '--quiet', 'HEAD~1'], { env: gitEnv });
    symlinkSync(path.join(tmp, 'missing-target'), path.join(tempRepo, '.gitattributes'));
    const gaDangling = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(gaDangling.status, 0);
    assert.match(gaDangling.stderr, /\.gitattributes/);
    rmSync(path.join(tempRepo, '.gitattributes'));

    // 2. src/cli/public-revision.txt collision (working tree + committed ref + dangling symlink)
    writeFileSync(path.join(tempRepo, 'src', 'cli', 'public-revision.txt'), 'fake\n', 'utf8');
    const revWt = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(revWt.status, 0);
    assert.match(revWt.stderr, /public-revision\.txt/);

    execFileSync('git', ['-C', tempRepo, 'add', 'src/cli/public-revision.txt'], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'commit', '--quiet', '-m', 'Add public-revision.txt'], { env: gitEnv });
    const revRef = runSync(['--check', 'HEAD'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(revRef.status, 0);
    assert.match(revRef.stderr, /public-revision\.txt/);

    execFileSync('git', ['-C', tempRepo, 'reset', '--hard', '--quiet', 'HEAD~1'], { env: gitEnv });
    symlinkSync(path.join(tmp, 'missing-target'), path.join(tempRepo, 'src', 'cli', 'public-revision.txt'));
    const revDangling = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(revDangling.status, 0);
    assert.match(revDangling.stderr, /public-revision\.txt/);
    rmSync(path.join(tempRepo, 'src', 'cli', 'public-revision.txt'));

    // 3. Symlink parent: replace src/cli with a symlink
    const savedCliDir = path.join(tmp, 'saved-cli');
    execFileSync('cp', ['-a', path.join(tempRepo, 'src', 'cli'), savedCliDir], { env: gitEnv });
    rmSync(path.join(tempRepo, 'src', 'cli'), { recursive: true, force: true });
    symlinkSync(savedCliDir, path.join(tempRepo, 'src', 'cli'));
    const cliSymlinkRes = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(cliSymlinkRes.status, 0);
    assert.match(cliSymlinkRes.stderr, /symlink/i);
    rmSync(path.join(tempRepo, 'src', 'cli'));
    execFileSync('git', ['-C', tempRepo, 'checkout', '--', 'src/cli'], { env: gitEnv });

    // 4. PHP leak outside src/wp-bridge/
    const phpLeakPath = path.join(tempRepo, 'src', 'cli', 'leak.php');
    writeFileSync(phpLeakPath, '<?php echo 1;\n', 'utf8');
    const phpLeakRes = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(phpLeakRes.status, 0);
    assert.match(phpLeakRes.stderr, /PHP file/i);
    rmSync(phpLeakPath);

    // 5. Secret leak (untracked working tree file + committed gitignored .env)
    const pemLeakPath = path.join(tempRepo, 'src', 'secret.pem');
    writeFileSync(pemLeakPath, 'SECRET=1\n', 'utf8');
    const pemLeakRes = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(pemLeakRes.status, 0);
    assert.match(pemLeakRes.stderr, /sensitive file/i);
    rmSync(pemLeakPath);

    const envLeakPath = path.join(tempRepo, 'src', '.env');
    writeFileSync(envLeakPath, 'SECRET=1\n', 'utf8');
    execFileSync('git', ['-C', tempRepo, 'add', '-f', 'src/.env'], { env: gitEnv });
    execFileSync('git', ['-C', tempRepo, 'commit', '--quiet', '-m', 'Add secret env'], { env: gitEnv });
    const envLeakRes = runSync(['--check', 'HEAD'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(envLeakRes.status, 0);
    assert.match(envLeakRes.stderr, /sensitive file/i);
    execFileSync('git', ['-C', tempRepo, 'reset', '--hard', '--quiet', 'HEAD~1'], { env: gitEnv });

    // 6. gutendocs-internal reference in package.json
    const pkgPath = path.join(tempRepo, 'package.json');
    const origPkg = readFileSync(pkgPath, 'utf8');
    const mutatedPkg = JSON.parse(origPkg);
    mutatedPkg.repository = {
      type: 'git',
      url: 'git+https://github.com/PressWOW/gutendocs-internal.git',
    };
    writeFileSync(pkgPath, JSON.stringify(mutatedPkg, null, 2), 'utf8');
    const internalLeakRes = runSync(['--check'], { cwd: tempRepo, env: gitEnv });
    assert.notEqual(internalLeakRes.status, 0);
    assert.match(internalLeakRes.stderr, /gutendocs-internal/i);
    writeFileSync(pkgPath, origPkg, 'utf8');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
