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
const RELEASE_SCRIPT = path.join(REPO_ROOT, 'bin', 'release');
const HAS_RELEASE_SCRIPT = existsSync(RELEASE_SCRIPT);
const HAS_DEV_SHM = existsSync('/dev/shm');
const HAS_SCRIPT_PTY = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0;
const EXPECTED_GITATTRIBUTES = 'src/cli/public-revision.txt export-subst\n';
const EXPECTED_PLACEHOLDER = '$Format:%H$\n';
const FORBIDDEN_ROOTS = [
  'internal-docs',
  '.paseo',
  '.paseo-factory',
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

function createReleaseFixture(tmp, { version = '0.8.0', files = ['src/', 'skills/', 'LICENSE', 'README.md'] } = {}) {
  const gitEnv = offlineEnv({
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Test Committer',
    GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  });
  const originBare = path.join(tmp, 'origin.git');
  const publicBare = path.join(tmp, 'public.git');
  const repoDir = path.join(tmp, 'repo');
  execFileSync('git', ['init', '--bare', '-b', 'main', originBare], { env: gitEnv });
  execFileSync('git', ['init', '--bare', '-b', 'main', publicBare], { env: gitEnv });
  mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
  mkdirSync(path.join(repoDir, 'src', 'cli'), { recursive: true });
  mkdirSync(path.join(repoDir, 'skills', 'gutendocs'), { recursive: true });
  mkdirSync(path.join(repoDir, 'public-docs', 'docs', 'docs', 'pages', 'help', 'changelog'), { recursive: true });

  copyFileSync(RELEASE_SCRIPT, path.join(repoDir, 'bin', 'release'));
  chmodSync(path.join(repoDir, 'bin', 'release'), 0o755);
  copyFileSync(SYNC_SCRIPT, path.join(repoDir, 'bin', 'sync-public'));
  chmodSync(path.join(repoDir, 'bin', 'sync-public'), 0o755);
  writeFileSync(
    path.join(repoDir, 'bin', 'check'),
    '#!/usr/bin/env bash\nset -euo pipefail\ngit rev-parse HEAD > "$(git rev-parse --git-dir)/check-passed"\n',
    'utf8',
  );
  chmodSync(path.join(repoDir, 'bin', 'check'), 0o755);

  const pkg = {
    name: '@presswow/gutendocs',
    version,
    license: 'MIT',
    publishConfig: { access: 'public' },
    bin: { gutendocs: 'src/cli/index.js' },
    files,
  };
  writeFileSync(path.join(repoDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  writeFileSync(
    path.join(repoDir, 'package-lock.json'),
    `${JSON.stringify({ name: '@presswow/gutendocs', version, lockfileVersion: 3, packages: { '': { name: '@presswow/gutendocs', version } } }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(repoDir, 'LICENSE'),
    'MIT License\n\nCopyright (c) 2027 Stefanie Hetjens\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n',
    'utf8',
  );
  writeFileSync(path.join(repoDir, 'README.md'), '# Gutendocs\n', 'utf8');
  writeFileSync(path.join(repoDir, 'src', 'cli', 'index.js'), '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
  chmodSync(path.join(repoDir, 'src', 'cli', 'index.js'), 0o755);
  writeFileSync(path.join(repoDir, 'skills', 'gutendocs', 'SKILL.md'), '# Skill\n', 'utf8');
  const changelogRel = 'public-docs/docs/docs/pages/help/changelog/index.md';
  writeFileSync(
    path.join(repoDir, changelogRel),
    '---\ntitle: Changelog\n---\n\n## Unreleased\n\n- Install from npm by default.\n\n## 0.8.0 - 2026-12-20\n\n- Prior release.\n',
    'utf8',
  );

  execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', originBare], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '--quiet', '-m', 'Initial'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'push', '--quiet', '-u', 'origin', 'main'], { env: gitEnv });

  return { repoDir, originBare, publicBare, changelogRel, gitEnv };
}

function createNpmReleaseStub(tmp) {
  const realNpm = spawnSync('which', ['npm'], { encoding: 'utf8' }).stdout.trim();
  const stubBin = path.join(tmp, 'npm-stub-bin');
  const logFile = path.join(tmp, 'npm-stub.log');
  const publishedMetaFile = path.join(tmp, 'published-tarball.json');
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(
    path.join(stubBin, 'npm'),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
if [[ "$cmd" == "version" || "$cmd" == "pack" ]]; then
  if [[ "$cmd" == "pack" && -n "\${GD_NPM_PACK_STAGE_LOG:-}" ]]; then
    for arg in "$@"; do
      case "$arg" in
        --pack-destination=*) printf '%s\\n' "\${arg#--pack-destination=}" >> "$GD_NPM_PACK_STAGE_LOG" ;;
      esac
    done
  fi
  exec ${JSON.stringify(realNpm)} "$@"
fi
printf '%s\\0' "$PWD" "$#" "$@" >> "$GD_NPM_STUB_LOG"
usercfg=""
for arg in "$@"; do
  case "$arg" in
    --userconfig=*) usercfg="\${arg#--userconfig=}" ;;
  esac
done
if [[ "$cmd" == "login" ]]; then
  if [[ "\${GD_NPM_FAIL_CMD:-}" == "login" ]]; then
    echo "simulated npm login failure" >&2
    exit 1
  fi
  printf '//registry.npmjs.org/:_authToken=stub-token\\n' > "$usercfg"
  exit 0
fi
if [[ "$cmd" == "publish" ]]; then
  tarball="\${2:-}"
  if [[ -f "$tarball" ]]; then
    node -e '
      const { execFileSync } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const [tarball, outFile] = process.argv.slice(1);
      const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
        .split(/\\r?\\n/).filter(Boolean).map((p) => p.replace(/^package\\//, "")).sort();
      const pkg = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }));
      writeFileSync(outFile, JSON.stringify({ tarball, name: pkg.name, version: pkg.version, files }), "utf8");
    ' "$tarball" "$GD_NPM_PUBLISHED_META"
  fi
  if [[ "\${GD_NPM_FAIL_CMD:-}" == "publish" ]]; then
    echo "simulated npm publish failure" >&2
    exit 1
  fi
  exit 0
fi
if [[ "$cmd" == "logout" ]]; then
  rm -f "$usercfg"
  exit 0
fi
echo "unexpected npm subcommand: $*" >&2
exit 64
`,
    'utf8',
  );
  chmodSync(path.join(stubBin, 'npm'), 0o755);
  return {
    stubBin,
    logFile,
    publishedMetaFile,
    readCalls() {
      if (!existsSync(logFile)) return [];
      const parts = readFileSync(logFile, 'utf8').split('\0');
      if (parts.at(-1) === '') parts.pop();
      const calls = [];
      let i = 0;
      while (i < parts.length) {
        const cwd = parts[i++];
        const argc = Number(parts[i++]);
        const args = parts.slice(i, i + argc);
        i += argc;
        calls.push({ cwd, args });
      }
      return calls;
    },
    readPublishedMeta() {
      if (!existsSync(publishedMetaFile)) return null;
      return JSON.parse(readFileSync(publishedMetaFile, 'utf8'));
    },
    reset() {
      rmSync(logFile, { force: true });
      rmSync(publishedMetaFile, { force: true });
    },
  };
}

test(
  'bin/release --dry-run verifies release plan and packed tarball without login, tags, or git writes',
  { skip: !HAS_RELEASE_SCRIPT || !HAS_DEV_SHM },
  () => {
    const tmp = makeTempDir('gutendocs-release-dry-');
    try {
      const { repoDir, originBare, publicBare, changelogRel, gitEnv } = createReleaseFixture(tmp);
      const poisonedHome = path.join(tmp, 'poisoned-home');
      mkdirSync(poisonedHome, { recursive: true });
      writeFileSync(
        path.join(poisonedHome, '.npmrc'),
        'dry-run=true\nregistry=https://poisoned.invalid/\n@presswow:registry=https://poisoned.invalid/\n//registry.npmjs.org/:_authToken=stale-token\n',
        'utf8',
      );
      const stub = createNpmReleaseStub(tmp);
      const packStageLog = path.join(tmp, 'pack-stage.log');
      const env = {
        ...gitEnv,
        HOME: poisonedHome,
        PATH: `${stub.stubBin}:${gitEnv.PATH || ''}`,
        GUTENDOCS_PUBLIC_REMOTE: publicBare,
        GD_NPM_STUB_LOG: stub.logFile,
        GD_NPM_PACK_STAGE_LOG: packStageLog,
      };
      const headBefore = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();
      const pkgBefore = readFileSync(path.join(repoDir, 'package.json'), 'utf8');
      const changelogBefore = readFileSync(path.join(repoDir, changelogRel), 'utf8');

      const dry = spawnSync('bash', ['bin/release', '--version', '0.9.0', '--dry-run'], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
      });
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /Verified @presswow\/gutendocs@0\.9\.0 for public npm publication/);
      assert.match(dry.stdout, /RESULT: DRY-RUN/);

      const stagesAfterOk = readFileSync(packStageLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.equal(stagesAfterOk.length, 1);
      assert.match(stagesAfterOk[0], /^\/dev\/shm\/gutendocs-release\./);
      assert.equal(existsSync(stagesAfterOk[0]), false, '--dry-run must clean up its /dev/shm stage directory');
      assert.deepEqual(stub.readCalls(), [], '--dry-run must not call npm login, publish, or logout');
      assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim(), headBefore);
      assert.equal(execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { env, encoding: 'utf8' }).trim(), '');
      assert.equal(readFileSync(path.join(repoDir, 'package.json'), 'utf8'), pkgBefore);
      assert.equal(readFileSync(path.join(repoDir, changelogRel), 'utf8'), changelogBefore);
      assert.equal(execFileSync('git', ['-C', originBare, 'tag', '--list'], { env, encoding: 'utf8' }).trim(), '');
      assert.equal(execFileSync('git', ['-C', publicBare, 'for-each-ref'], { env, encoding: 'utf8' }).trim(), '');

      // Tarball file verification must fail if package.json files omits a tracked release directory.
      const pkgDrifted = JSON.parse(pkgBefore);
      pkgDrifted.files = ['src/', 'LICENSE', 'README.md'];
      writeFileSync(path.join(repoDir, 'package.json'), `${JSON.stringify(pkgDrifted, null, 2)}\n`, 'utf8');
      execFileSync('git', ['-C', repoDir, 'commit', '--quiet', '-am', 'Omit skills from files'], { env });
      execFileSync('git', ['-C', repoDir, 'push', '--quiet', 'origin', 'main'], { env });

      const driftRes = spawnSync('bash', ['bin/release', '--version', '0.9.0', '--dry-run'], {
        cwd: repoDir,
        env,
        encoding: 'utf8',
      });
      assert.notEqual(driftRes.status, 0, 'pack_release must reject tarball missing tracked skills/');
      assert.match(driftRes.stdout + driftRes.stderr, /skills\/gutendocs\/SKILL\.md/);
      const stagesAfterDrift = readFileSync(packStageLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.equal(stagesAfterDrift.length, 2);
      assert.equal(existsSync(stagesAfterDrift[1]), false, 'failed --dry-run must still clean up its /dev/shm stage directory');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  'bin/release enforces TTY, publishes verified tarball with isolated tmpfs session, and handles failure boundaries safely',
  { skip: !HAS_RELEASE_SCRIPT || !HAS_DEV_SHM || !HAS_SCRIPT_PTY },
  () => {
    const tmp = makeTempDir('gutendocs-release-live-');
    try {
      const { repoDir, originBare, publicBare, changelogRel, gitEnv } = createReleaseFixture(tmp);
      const poisonedHome = path.join(tmp, 'poisoned-home');
      mkdirSync(poisonedHome, { recursive: true });
      writeFileSync(
        path.join(poisonedHome, '.npmrc'),
        'dry-run=true\nregistry=https://poisoned.invalid/\n@presswow:registry=https://poisoned.invalid/\n//registry.npmjs.org/:_authToken=stale-token\n',
        'utf8',
      );
      const stub = createNpmReleaseStub(tmp);
      const baseEnv = {
        ...gitEnv,
        HOME: poisonedHome,
        PATH: `${stub.stubBin}:${gitEnv.PATH || ''}`,
        GUTENDOCS_PUBLIC_REMOTE: publicBare,
        GD_NPM_STUB_LOG: stub.logFile,
        GD_NPM_PUBLISHED_META: stub.publishedMetaFile,
      };
      const runInPty = (args, extraEnv = {}) => {
        const quoted = ['bash', 'bin/release', ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
        return spawnSync('script', ['-qefc', quoted, '/dev/null'], {
          cwd: repoDir,
          env: { ...baseEnv, ...extraEnv },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      };

      // 1. Non-TTY live release fails before touching git or npm.
      const head0 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env: baseEnv, encoding: 'utf8' }).trim();
      const nonTty = spawnSync('bash', ['bin/release', '--version', '0.9.0', '--no-github-release'], {
        cwd: repoDir,
        env: baseEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.notEqual(nonTty.status, 0);
      assert.match(nonTty.stderr, /interactive terminal/i);
      assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env: baseEnv, encoding: 'utf8' }).trim(), head0);
      assert.deepEqual(stub.readCalls(), []);

      // 2. Failed npm login rolls back the release commit and leaves no tags or tmpfs stage dir.
      const loginFail = runInPty(['--version', '0.9.0', '--no-github-release'], { GD_NPM_FAIL_CMD: 'login' });
      assert.notEqual(loginFail.status, 0);
      assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env: baseEnv, encoding: 'utf8' }).trim(), head0);
      assert.equal(execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { env: baseEnv, encoding: 'utf8' }).trim(), '');
      assert.equal(execFileSync('git', ['-C', originBare, 'tag', '--list'], { env: baseEnv, encoding: 'utf8' }).trim(), '');
      assert.equal(execFileSync('git', ['-C', publicBare, 'tag', '--list'], { env: baseEnv, encoding: 'utf8' }).trim(), '');
      const failLoginCalls = stub.readCalls();
      assert.equal(failLoginCalls.length, 1);
      assert.equal(failLoginCalls[0].args[0], 'login');
      assert.equal(existsSync(failLoginCalls[0].cwd), false, 'tmpfs stage directory must be removed on login failure');

      // 3. Happy path: login -> push/tag origin + public -> publish verified tarball -> logout + remove stage dir.
      stub.reset();
      const ok = runInPty(['--version', '0.9.0', '--no-github-release']);
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /RESULT: RELEASED/);
      assert.equal(JSON.parse(readFileSync(path.join(repoDir, 'package.json'), 'utf8')).version, '0.9.0');
      assert.match(readFileSync(path.join(repoDir, changelogRel), 'utf8'), /^## 0\.9\.0 - \d{4}-\d{2}-\d{2}$/m);
      const originTagSha = execFileSync('git', ['-C', originBare, 'rev-parse', 'v0.9.0^{commit}'], { env: baseEnv, encoding: 'utf8' }).trim();
      const publicTagSha = execFileSync('git', ['-C', publicBare, 'rev-parse', 'v0.9.0^{commit}'], { env: baseEnv, encoding: 'utf8' }).trim();
      assert.notEqual(originTagSha, publicTagSha, 'public release tag must point to exported public commit, not internal commit');

      const okCalls = stub.readCalls();
      assert.deepEqual(okCalls.map((c) => c.args[0]), ['login', 'publish', 'logout']);
      const stageDir = okCalls[0].cwd;
      assert.match(stageDir, /^\/dev\/shm\/gutendocs-release\./);
      const requiredSessionFlags = [
        `--userconfig=${stageDir}/npmrc`,
        '--registry=https://registry.npmjs.org/',
        '--@presswow:registry=https://registry.npmjs.org/',
        '--browser=false',
      ];
      for (const call of okCalls) {
        for (const flag of requiredSessionFlags) {
          assert.ok(call.args.includes(flag), `${call.args[0]} must include ${flag}`);
        }
      }
      assert.ok(okCalls[0].args.includes('--auth-type=web'), 'login must use web auth');
      assert.equal(okCalls[1].args[1], `${stageDir}/presswow-gutendocs-0.9.0.tgz`);
      for (const flag of ['--access=public', '--tag=latest', '--ignore-scripts']) {
        assert.ok(okCalls[1].args.includes(flag), `publish must include ${flag}`);
      }
      assert.equal(existsSync(stageDir), false, 'tmpfs stage directory must be removed after logout');

      const published = stub.readPublishedMeta();
      assert.ok(published, 'published tarball must exist and be readable when npm publish runs');
      assert.equal(published.name, '@presswow/gutendocs');
      assert.equal(published.version, '0.9.0');
      assert.deepEqual(published.files, [
        'LICENSE',
        'README.md',
        'package.json',
        'skills/gutendocs/SKILL.md',
        'src/cli/index.js',
      ]);

      // 4. Existing tag on public remote aborts before commit or npm login.
      stub.reset();
      const headAfter090 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env: baseEnv, encoding: 'utf8' }).trim();
      const dupTagRes = runInPty(['--version', '0.9.0', '--no-github-release']);
      assert.notEqual(dupTagRes.status, 0);
      assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { env: baseEnv, encoding: 'utf8' }).trim(), headAfter090);
      assert.deepEqual(stub.readCalls(), []);

      // 5. Failed bin/sync-public --tag after origin push stops before npm publish, logs out, and prints retry hint.
      stub.reset();
      const addUnreleased = (note) => {
        const src = readFileSync(path.join(repoDir, changelogRel), 'utf8');
        writeFileSync(path.join(repoDir, changelogRel), src.replace(/^## /m, `## Unreleased\n\n- ${note}\n\n## `), 'utf8');
        execFileSync('git', ['-C', repoDir, 'commit', '--quiet', '-am', `Prepare notes: ${note}`], { env: baseEnv });
        execFileSync('git', ['-C', repoDir, 'push', '--quiet', 'origin', 'main'], { env: baseEnv });
      };
      addUnreleased('Sync failure test.');
      const rejectHook = path.join(publicBare, 'hooks', 'pre-receive');
      writeFileSync(rejectHook, '#!/usr/bin/env bash\necho "simulated public push failure" >&2\nexit 1\n', 'utf8');
      chmodSync(rejectHook, 0o755);

      const syncFail = runInPty(['--security', '--no-github-release']);
      rmSync(rejectHook, { force: true });
      assert.notEqual(syncFail.status, 0);
      assert.match(syncFail.stdout + syncFail.stderr, /origin released\. Retry \.\/bin\/sync-public --tag v0\.9\.1/);
      const syncFailCalls = stub.readCalls();
      assert.deepEqual(syncFailCalls.map((c) => c.args[0]), ['login', 'logout'], 'must not call npm publish when sync-public fails');
      assert.equal(existsSync(syncFailCalls[0].cwd), false, 'tmpfs stage directory must be removed after sync-public failure');

      // 6. Failed npm publish after both git pushes preserves commit/tags, prints recovery hint, logs out, and cleans stage dir.
      stub.reset();
      addUnreleased('Publish failure test.');
      const pubFail = runInPty(['--security', '--no-github-release'], { GD_NPM_FAIL_CMD: 'publish' });
      assert.notEqual(pubFail.status, 0);
      assert.match(pubFail.stdout + pubFail.stderr, /Git tags pushed\. Check npm for @presswow\/gutendocs@0\.9\.2/);
      assert.equal(execFileSync('git', ['-C', originBare, 'tag', '--list', 'v0.9.2'], { env: baseEnv, encoding: 'utf8' }).trim(), 'v0.9.2');
      assert.equal(execFileSync('git', ['-C', publicBare, 'tag', '--list', 'v0.9.2'], { env: baseEnv, encoding: 'utf8' }).trim(), 'v0.9.2');
      const pubFailCalls = stub.readCalls();
      assert.deepEqual(pubFailCalls.map((c) => c.args[0]), ['login', 'publish', 'logout']);
      assert.equal(existsSync(pubFailCalls[0].cwd), false, 'tmpfs stage directory must be removed after publish failure');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);
