import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatCliError, runCli } from '../../src/cli/index.js';
import { sanitizeCliText } from '../../src/cli/progress.js';
import { readPackageVersion, resolveCliVersion } from '../../src/cli/version.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');

function createBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    toString() {
      return text;
    },
  };
}

test('CLI entrypoint has executable bit and responds to --help, --version, and unknown commands', async () => {
  const mode = statSync(CLI_ENTRY).mode;
  assert.ok((mode & 0o111) !== 0, 'src/cli/index.js must be executable');

  const helpOut = execFileSync(process.execPath, [CLI_ENTRY, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage: gutendocs/);
  assert.match(helpOut, /init/);
  assert.match(helpOut, /edit/);
  assert.match(helpOut, /\bcheck\b/);
  assert.match(helpOut, /build/);
  assert.match(helpOut, /\bpreview\b/);
  assert.match(helpOut, /deploy/);

  const unknownErr = createBufferStream();
  const unknownCode = await runCli(['bogus'], {
    stdout: createBufferStream(),
    stderr: unknownErr,
  });
  assert.equal(unknownCode, 1);
  assert.match(unknownErr.toString(), /Unknown command "bogus"/);
  assert.match(unknownErr.toString(), /init, edit, check, build, preview, deploy/);

  const expectedHead = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const expectedVersion = `${readPackageVersion(REPO_ROOT)} (checkout ${expectedHead})`;

  const verOut = execFileSync(process.execPath, [CLI_ENTRY, '--version'], { encoding: 'utf8' });
  assert.equal(verOut, `${expectedVersion}\n`);

  const shortVerOut = execFileSync(process.execPath, [CLI_ENTRY, '-v'], { encoding: 'utf8' });
  assert.equal(shortVerOut, verOut);

  // Executing through a symlink from an unrelated git cwd must still resolve the CLI package's own provenance
  const linkDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-bin-link-'));
  const unrelatedRepoDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-unrelated-cwd-'));
  try {
    execFileSync('git', ['init'], { cwd: unrelatedRepoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: unrelatedRepoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: unrelatedRepoDir, stdio: 'ignore' });
    writeFileSync(path.join(unrelatedRepoDir, 'note.txt'), 'unrelated\n', 'utf8');
    execFileSync('git', ['add', 'note.txt'], { cwd: unrelatedRepoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: unrelatedRepoDir, stdio: 'ignore' });
    const unrelatedSha = execFileSync('git', ['-C', unrelatedRepoDir, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(unrelatedSha, expectedHead);

    const symlinkPath = path.join(linkDir, 'gutendocs');
    symlinkSync(CLI_ENTRY, symlinkPath);
    writeFileSync(path.join(unrelatedRepoDir, 'gutendocs.json'), '{ invalid json', 'utf8');
    const pollutedEnv = {
      ...process.env,
      GIT_DIR: path.join(unrelatedRepoDir, '.git'),
      GIT_WORK_TREE: unrelatedRepoDir,
    };
    const linkOut = execFileSync(process.execPath, [symlinkPath, '--version'], {
      cwd: unrelatedRepoDir,
      env: pollutedEnv,
      encoding: 'utf8',
    });
    assert.equal(linkOut, verOut);
    const linkShortOut = execFileSync(process.execPath, [symlinkPath, '-v'], {
      cwd: unrelatedRepoDir,
      env: pollutedEnv,
      encoding: 'utf8',
    });
    assert.equal(linkShortOut, verOut);
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
    rmSync(unrelatedRepoDir, { recursive: true, force: true });
  }
});

test('resolveCliVersion resolves checkout, worktree, detached HEAD, missing git, unrelated git, public marker, versioned package, and invalid manifests', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-version-prov-'));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };

  function runGit(cwd, args) {
    return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  }

  try {
    // 1. Normal git checkout + polluted GIT_DIR/GIT_WORK_TREE env overrides cleared
    const checkoutDir = path.join(root, 'checkout');
    mkdirSync(checkoutDir, { recursive: true });
    writeFileSync(path.join(checkoutDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    runGit(checkoutDir, ['init']);
    runGit(checkoutDir, ['config', 'user.name', 'Test User']);
    runGit(checkoutDir, ['config', 'user.email', 'test@example.com']);
    runGit(checkoutDir, ['add', 'package.json']);
    runGit(checkoutDir, ['commit', '-m', 'first']);
    const sha1 = runGit(checkoutDir, ['rev-parse', '--verify', 'HEAD']);
    assert.match(sha1, /^[0-9a-f]{40}$/);

    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `0.0.0 (checkout ${sha1})`);
    assert.equal(
      resolveCliVersion({
        packageRoot: checkoutDir,
        env: {
          ...process.env,
          GIT_DIR: '/nonexistent/git-dir',
          GIT_WORK_TREE: '/nonexistent/work-tree',
        },
      }),
      `0.0.0 (checkout ${sha1})`,
    );

    // Strip ALL /^GIT_/i keys (including GIT_CONFIG*, mixed-case git_dir) and pass cwd: packageRoot
    let capturedGitOptions = null;
    const inspectedVersion = resolveCliVersion({
      packageRoot: checkoutDir,
      env: {
        PATH: process.env.PATH,
        CUSTOM_SAFE_VAR: 'keep',
        GIT_CONFIG: '/tmp/evil-config',
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor=echo pwn'",
        GIT_CONFIG_COUNT: '1',
        GIT_NAMESPACE: 'evil',
        GIT_SUPER_PREFIX: 'evil/',
        git_dir: '/nonexistent/lowercase-git-dir',
      },
      execFileSync: (_bin, _args, opts) => {
        capturedGitOptions = opts;
        return `${sha1}\n`;
      },
    });
    assert.equal(inspectedVersion, `0.0.0 (checkout ${sha1})`);
    assert.equal(capturedGitOptions?.cwd, realpathSync(checkoutDir));
    assert.equal(capturedGitOptions?.env?.CUSTOM_SAFE_VAR, 'keep');
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG, undefined);
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG_COUNT, undefined);
    assert.equal(capturedGitOptions?.env?.GIT_NAMESPACE, undefined);
    assert.equal(capturedGitOptions?.env?.GIT_SUPER_PREFIX, undefined);
    assert.equal(capturedGitOptions?.env?.git_dir, undefined);
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG_SYSTEM, '/dev/null');
    assert.equal(capturedGitOptions?.env?.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(capturedGitOptions?.env?.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(capturedGitOptions?.env?.GIT_TERMINAL_PROMPT, '0');
    assert.equal(capturedGitOptions?.env?.GIT_NO_LAZY_FETCH, '1');

    // 2. Git worktree (.git regular file pointing to worktree gitdir)
    const worktreeDir = path.join(root, 'worktree');
    runGit(checkoutDir, ['worktree', 'add', '-b', 'wt-branch', worktreeDir]);
    assert.equal(lstatSync(path.join(worktreeDir, '.git')).isFile(), true);
    assert.equal(resolveCliVersion({ packageRoot: worktreeDir }), `0.0.0 (checkout ${sha1})`);

    // 3. Detached HEAD on a distinct commit + dirty checkout invariance
    writeFileSync(path.join(checkoutDir, 'second.txt'), 'two\n', 'utf8');
    runGit(checkoutDir, ['add', 'second.txt']);
    runGit(checkoutDir, ['commit', '-m', 'second']);
    const sha2 = runGit(checkoutDir, ['rev-parse', '--verify', 'HEAD']);
    assert.notEqual(sha2, sha1);

    // Dirty tracked modification and untracked file must not alter checkout SHA or append -dirty
    writeFileSync(path.join(checkoutDir, 'second.txt'), 'two-modified\n', 'utf8');
    writeFileSync(path.join(checkoutDir, 'untracked.txt'), 'dirty\n', 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `0.0.0 (checkout ${sha2})`);
    rmSync(path.join(checkoutDir, 'untracked.txt'));
    runGit(checkoutDir, ['checkout', '--', 'second.txt']);

    // Packed refs (no loose ref file under .git/refs/heads)
    const branchName = runGit(checkoutDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    runGit(checkoutDir, ['pack-refs', '--all', '--prune']);
    assert.equal(existsSync(path.join(checkoutDir, '.git', 'refs', 'heads', branchName)), false);
    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `0.0.0 (checkout ${sha2})`);

    // Detached HEAD
    runGit(checkoutDir, ['checkout', '--detach', sha1]);
    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `0.0.0 (checkout ${sha1})`);

    // 4. Missing or failing git binary -> checkout revision unknown
    assert.equal(
      resolveCliVersion({ packageRoot: checkoutDir, gitBin: path.join(root, 'no-such-git-bin') }),
      '0.0.0 (checkout revision unknown)',
    );
    assert.equal(
      resolveCliVersion({
        packageRoot: checkoutDir,
        execFileSync: () => 'not-a-valid-sha\n',
      }),
      '0.0.0 (checkout revision unknown)',
    );

    // Sanitized git env and timeout passed to git subprocess
    let capturedGitOpts = null;
    assert.equal(
      resolveCliVersion({
        packageRoot: checkoutDir,
        env: {
          ...process.env,
          GIT_DIR: '/bad/dir',
          GIT_WORK_TREE: '/bad/wt',
          GIT_COMMON_DIR: '/bad/common',
          GIT_INDEX_FILE: '/bad/index',
          GIT_OBJECT_DIRECTORY: '/bad/objects',
          GIT_ALTERNATE_OBJECT_DIRECTORIES: '/bad/alt',
        },
        execFileSync: (_bin, _args, opts) => {
          capturedGitOpts = opts;
          return `${sha1}\n`;
        },
      }),
      `0.0.0 (checkout ${sha1})`,
    );
    assert.ok(capturedGitOpts && typeof capturedGitOpts.timeout === 'number' && capturedGitOpts.timeout > 0);
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    ]) {
      assert.equal(key in capturedGitOpts.env, false, `${key} must be stripped from git env`);
    }
    assert.equal(capturedGitOpts.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(capturedGitOpts.env.GIT_NO_LAZY_FETCH, '1');
    assert.equal(capturedGitOpts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(capturedGitOpts.env.GIT_CEILING_DIRECTORIES, path.dirname(realpathSync(checkoutDir)));

    // 5. Unrelated parent git repo must NOT leak into a non-git nested package root,
    //    nor into a nested package root with an empty/corrupt .git directory,
    //    and a symlinked .git entry must NOT be treated as an own checkout
    const nestedPkgDir = path.join(checkoutDir, 'nested-pkg');
    mkdirSync(nestedPkgDir, { recursive: true });
    writeFileSync(path.join(nestedPkgDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: nestedPkgDir }), '0.0.0 (revision unknown)');

    const corruptChildDir = path.join(checkoutDir, 'corrupt-child');
    mkdirSync(path.join(corruptChildDir, '.git'), { recursive: true });
    writeFileSync(path.join(corruptChildDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: corruptChildDir }), '0.0.0 (checkout revision unknown)');

    const symlinkGitPkgDir = path.join(root, 'symlink-git-pkg');
    mkdirSync(symlinkGitPkgDir, { recursive: true });
    writeFileSync(path.join(symlinkGitPkgDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    symlinkSync(path.join(checkoutDir, '.git'), path.join(symlinkGitPkgDir, '.git'));
    assert.equal(resolveCliVersion({ packageRoot: symlinkGitPkgDir }), '0.0.0 (revision unknown)');

    // 6. Expanded 40-hex src/cli/public-revision.txt, checkout precedence, and versioned provenance
    const publicSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const archivePkgDir = path.join(root, 'archive-pkg');
    mkdirSync(path.join(archivePkgDir, 'src', 'cli'), { recursive: true });
    writeFileSync(path.join(archivePkgDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    writeFileSync(path.join(archivePkgDir, 'src', 'cli', 'public-revision.txt'), `${publicSha}\n`, 'utf8');
    assert.equal(
      resolveCliVersion({ packageRoot: archivePkgDir }),
      `0.0.0 (github PressWOW/gutendocs#${publicSha})`,
    );

    // Checkout .git takes precedence over src/cli/public-revision.txt, and preserves non-0.0.0 version
    const checkoutMarkerPath = path.join(checkoutDir, 'src', 'cli', 'public-revision.txt');
    mkdirSync(path.dirname(checkoutMarkerPath), { recursive: true });
    writeFileSync(checkoutMarkerPath, `${publicSha}\n`, 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `0.0.0 (checkout ${sha1})`);
    writeFileSync(path.join(checkoutDir, 'package.json'), JSON.stringify({ version: '1.2.3-rc.1' }), 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: checkoutDir }), `1.2.3-rc.1 (checkout ${sha1})`);
    writeFileSync(path.join(checkoutDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    rmSync(path.join(checkoutDir, 'src'), { recursive: true, force: true });

    // Non-0.0.0 public archive retains github provenance
    writeFileSync(path.join(archivePkgDir, 'package.json'), JSON.stringify({ version: '1.2.3-rc.1' }), 'utf8');
    assert.equal(
      resolveCliVersion({ packageRoot: archivePkgDir }),
      `1.2.3-rc.1 (github PressWOW/gutendocs#${publicSha})`,
    );
    writeFileSync(path.join(archivePkgDir, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');

    // 7. Unexpanded $Format:%H$, malformed/short/uppercase/oversized marker, and symlinked marker/parent dirs fall through
    for (const badMarker of [
      '$Format:%H$\n',
      'deadbeef\n',
      `${publicSha.toUpperCase()}\n`,
      `${publicSha}a\n`,
      `${publicSha}\nextra\n`,
      `${publicSha}${' '.repeat(120)}\n`,
    ]) {
      writeFileSync(path.join(archivePkgDir, 'src', 'cli', 'public-revision.txt'), badMarker, 'utf8');
      assert.equal(
        resolveCliVersion({ packageRoot: archivePkgDir }),
        '0.0.0 (revision unknown)',
        `bad marker should fall through: ${JSON.stringify(badMarker)}`,
      );
    }

    const externalShaFile = path.join(root, 'external-sha.txt');
    writeFileSync(externalShaFile, `${publicSha}\n`, 'utf8');
    rmSync(path.join(archivePkgDir, 'src', 'cli', 'public-revision.txt'));
    symlinkSync(externalShaFile, path.join(archivePkgDir, 'src', 'cli', 'public-revision.txt'));
    assert.equal(resolveCliVersion({ packageRoot: archivePkgDir }), '0.0.0 (revision unknown)');

    // Symlinked src/cli parent directory must be rejected
    const externalCliDir = path.join(root, 'external-cli-dir');
    mkdirSync(externalCliDir, { recursive: true });
    writeFileSync(path.join(externalCliDir, 'public-revision.txt'), `${publicSha}\n`, 'utf8');
    const symlinkCliPkg = path.join(root, 'symlink-cli-pkg');
    mkdirSync(path.join(symlinkCliPkg, 'src'), { recursive: true });
    writeFileSync(path.join(symlinkCliPkg, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    symlinkSync(externalCliDir, path.join(symlinkCliPkg, 'src', 'cli'));
    assert.equal(resolveCliVersion({ packageRoot: symlinkCliPkg }), '0.0.0 (revision unknown)');

    // Symlinked src/ parent directory must be rejected
    const externalSrcDir = path.join(root, 'external-src-dir');
    mkdirSync(path.join(externalSrcDir, 'cli'), { recursive: true });
    writeFileSync(path.join(externalSrcDir, 'cli', 'public-revision.txt'), `${publicSha}\n`, 'utf8');
    const symlinkSrcPkg = path.join(root, 'symlink-src-pkg');
    mkdirSync(symlinkSrcPkg, { recursive: true });
    writeFileSync(path.join(symlinkSrcPkg, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf8');
    symlinkSync(externalSrcDir, path.join(symlinkSrcPkg, 'src'));
    assert.equal(resolveCliVersion({ packageRoot: symlinkSrcPkg }), '0.0.0 (revision unknown)');

    // Versioned package with unexpanded/symlinked marker falls through to plain <version>
    writeFileSync(path.join(archivePkgDir, 'package.json'), JSON.stringify({ version: '1.2.3' }), 'utf8');
    assert.equal(resolveCliVersion({ packageRoot: archivePkgDir }), '1.2.3');

    // 8. Versioned packages without .git or marker, plus invalid manifest sanitization
    const versionedDir = path.join(root, 'versioned-pkg');
    mkdirSync(versionedDir, { recursive: true });
    for (const validVer of ['1.2.3', '0.0.0-rehearsal.1', '2.0.0-rc.1+build.42']) {
      writeFileSync(path.join(versionedDir, 'package.json'), JSON.stringify({ version: validVer }), 'utf8');
      assert.equal(readPackageVersion(versionedDir), validVer);
      assert.equal(resolveCliVersion({ packageRoot: versionedDir }), validVer);
    }

    for (const invalidVer of [
      'https://github.com/PressWOW/gutendocs',
      '1.2.3 (injected)',
      '01.2.3',
      '1.2',
      '1.2.3\n',
      '',
      null,
      123,
    ]) {
      writeFileSync(path.join(versionedDir, 'package.json'), JSON.stringify({ version: invalidVer }), 'utf8');
      assert.equal(readPackageVersion(versionedDir), '0.0.0');
      assert.equal(resolveCliVersion({ packageRoot: versionedDir }), '0.0.0 (revision unknown)');
    }

    rmSync(path.join(versionedDir, 'package.json'));
    assert.equal(readPackageVersion(versionedDir), '0.0.0');
    assert.equal(resolveCliVersion({ packageRoot: versionedDir }), '0.0.0 (revision unknown)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs init scaffolds starter docs, skill, and .gitignore without creating gutendocs.json or clobbering existing files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-test-'));
  try {
    const projectDir = path.join(dir, 'my-docs');
    const out1 = createBufferStream();
    const err1 = createBufferStream();

    const code1 = await runCli(['init', 'my-docs'], { cwd: dir, stdout: out1, stderr: err1 });
    assert.equal(code1, 0);
    assert.equal(err1.toString(), '');

    // Workflow 2: gutendocs.json is on-demand only — init must NOT create it
    assert.equal(existsSync(path.join(projectDir, 'gutendocs.json')), false, 'init must not create gutendocs.json');

    // Starter docs with Markdown + callout, posts dir, skill, .gitignore
    const indexMd = readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8');
    assert.match(indexMd, /^---\ntitle: "My Docs"\n---/);
    assert.match(indexMd, /:::note\[/);
    assert.equal(statSync(path.join(projectDir, 'docs', 'posts')).isDirectory(), true);
    const skillPath = path.join(projectDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    const statePath = path.join(projectDir, '.gutendocs', 'skill-state.json');
    assert.equal(existsSync(skillPath), true);
    assert.equal(existsSync(statePath), true);

    const gitignore = readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
    assert.match(gitignore, /^dist\/$/m);
    assert.match(gitignore, /^\.gutendocs\/$/m);

    // Workflow 11: re-run init auto-refreshes an unchanged prior bundled skill
    const bundledBytes = readFileSync(path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md'));
    const priorBytes = Buffer.from('# Prior bundled skill\n', 'utf8');
    const priorSha = createHash('sha256').update(priorBytes).digest('hex');
    writeFileSync(skillPath, priorBytes);
    writeFileSync(statePath, JSON.stringify({ version: 1, sha256: priorSha }));

    // Modify existing docs and .gitignore -> existing files must be preserved!
    writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), '---\ntitle: Custom\n---\n\nKeep me.\n');
    writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/\ndist/\n');

    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli(['init'], { cwd: projectDir, stdout: out2, stderr: err2 });
    assert.equal(code2, 0);
    assert.equal(existsSync(path.join(projectDir, 'gutendocs.json')), false);
    assert.deepEqual(readFileSync(skillPath), bundledBytes, 'unchanged prior bundled skill must auto-refresh');
    assert.match(out2.toString(), /\.agents\/skills\/gutendocs\/SKILL\.md \(updated\)/);
    assert.match(
      readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8'),
      /Keep me\./,
    );
    const mergedGitignore = readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
    assert.match(mergedGitignore, /^node_modules\/$/m);
    assert.match(mergedGitignore, /^dist\/$/m);
    assert.match(mergedGitignore, /^\.gutendocs\/$/m);

    // Workflow 11: custom-edited skill is preserved verbatim on re-run
    const customSkill = Buffer.from('# Team custom skill\n', 'utf8');
    writeFileSync(skillPath, customSkill);
    const out3 = createBufferStream();
    assert.equal(await runCli(['init'], { cwd: projectDir, stdout: out3, stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(skillPath), customSkill);
    assert.match(out3.toString(), /Preserved:.*\.agents\/skills\/gutendocs\/SKILL\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs init preflights file/dir collisions before writing any files', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-collision-'));
  try {
    const cases = [
      {
        name: 'file blocking docs/',
        args: ['init'],
        setup: (p) => writeFileSync(path.join(p, 'docs'), 'blocking file', 'utf8'),
        checkIndexAbsent: true,
        checkGitignoreAbsent: true,
      },
      {
        name: 'file blocking docs/pages/',
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, 'docs'), { recursive: true });
          writeFileSync(path.join(p, 'docs', 'pages'), 'blocking file', 'utf8');
        },
        checkIndexAbsent: true,
        checkGitignoreAbsent: true,
      },
      {
        name: 'file blocking .agents/skills/gutendocs/',
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, '.agents', 'skills'), { recursive: true });
          writeFileSync(path.join(p, '.agents', 'skills', 'gutendocs'), 'blocking file', 'utf8');
        },
        checkIndexAbsent: true,
        checkGitignoreAbsent: true,
      },
      {
        name: 'file blocking target root',
        args: ['init', 'blocking-file'],
        setup: (p) => writeFileSync(path.join(p, 'blocking-file'), 'blocking root', 'utf8'),
        checkIndexAbsent: true,
        checkGitignoreAbsent: true,
      },
      {
        name: 'directory blocking .gitignore',
        args: ['init'],
        setup: (p) => mkdirSync(path.join(p, '.gitignore'), { recursive: true }),
        checkIndexAbsent: true,
        checkGitignoreAbsent: false,
      },
      {
        name: 'directory blocking docs/pages/index.md',
        args: ['init'],
        setup: (p) => mkdirSync(path.join(p, 'docs', 'pages', 'index.md'), { recursive: true }),
        checkIndexAbsent: false,
        checkGitignoreAbsent: true,
      },
      {
        name: 'directory blocking .agents/skills/gutendocs/SKILL.md',
        args: ['init'],
        setup: (p) => mkdirSync(path.join(p, '.agents', 'skills', 'gutendocs', 'SKILL.md'), { recursive: true }),
        checkIndexAbsent: true,
        checkGitignoreAbsent: true,
      },
    ];

    for (const [idx, tc] of cases.entries()) {
      const dir = path.join(root, `case-${idx}`);
      mkdirSync(dir, { recursive: true });
      tc.setup(dir);

      const err = createBufferStream();
      const code = await runCli(tc.args, { cwd: dir, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1, `expected exit 1 for ${tc.name}`);
      assert.match(err.toString(), /Error \[init\]/, `expected init error for ${tc.name}`);
      assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false, `must not write gutendocs.json on ${tc.name}`);
      if (tc.checkIndexAbsent) {
        assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'index.md')), false, `must not write index.md on ${tc.name}`);
      }
      if (tc.checkGitignoreAbsent) {
        assert.equal(existsSync(path.join(dir, '.gitignore')), false, `must not write .gitignore on ${tc.name}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs init rejects symlinked file targets, dangling symlinks, and symlinked ancestor directories before writing anything', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-symlinks-'));
  try {
    const outsideDir = path.join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'sentinel.txt');
    writeFileSync(outsideFile, 'DO NOT TOUCH\n', 'utf8');

    // 1. Live symlinked file targets
    const fileCases = [
      { rel: path.join('docs', 'pages', 'index.md'), parents: ['docs', path.join('docs', 'pages')] },
      {
        rel: path.join('.agents', 'skills', 'gutendocs', 'SKILL.md'),
        parents: ['.agents', path.join('.agents', 'skills'), path.join('.agents', 'skills', 'gutendocs')],
      },
      { rel: '.gitignore', parents: [] },
    ];
    for (const [idx, fc] of fileCases.entries()) {
      const proj = path.join(root, `file-link-${idx}`);
      mkdirSync(proj, { recursive: true });
      for (const p of fc.parents) {
        mkdirSync(path.join(proj, p), { recursive: true });
      }
      symlinkSync(outsideFile, path.join(proj, fc.rel));

      const err = createBufferStream();
      const code = await runCli(['init'], { cwd: proj, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1, `expected failure for symlinked ${fc.rel}`);
      assert.match(err.toString(), /Error \[init\]/);
      assert.match(err.toString(), /symbolic link/i);
      assert.equal(readFileSync(outsideFile, 'utf8'), 'DO NOT TOUCH\n');
      if (fc.rel !== '.gitignore') {
        assert.equal(existsSync(path.join(proj, '.gitignore')), false);
      }
    }

    // 2. Dangling symlinks at file targets, scaffold dirs, and target directory
    const danglingTarget = path.join(root, 'never-created-target');
    const danglingCases = [
      { args: ['init'], setup: (p) => symlinkSync(danglingTarget, path.join(p, '.gitignore')) },
      { args: ['init'], setup: (p) => symlinkSync(danglingTarget, path.join(p, 'docs')) },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, 'docs'), { recursive: true });
          symlinkSync(danglingTarget, path.join(p, 'docs', 'pages'));
        },
      },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, 'docs'), { recursive: true });
          symlinkSync(danglingTarget, path.join(p, 'docs', 'posts'));
        },
      },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, '.agents'), { recursive: true });
          symlinkSync(danglingTarget, path.join(p, '.agents', 'skills'));
        },
      },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, '.agents', 'skills'), { recursive: true });
          symlinkSync(danglingTarget, path.join(p, '.agents', 'skills', 'gutendocs'));
        },
      },
      { args: ['init', 'dangling-project'], setup: (p) => symlinkSync(danglingTarget, path.join(p, 'dangling-project')) },
      {
        args: ['init', path.join('dangling-parent', 'sub')],
        setup: (p) => symlinkSync(danglingTarget, path.join(p, 'dangling-parent')),
      },
    ];
    for (const [idx, dc] of danglingCases.entries()) {
      const proj = path.join(root, `dangling-${idx}`);
      mkdirSync(proj, { recursive: true });
      dc.setup(proj);

      const err = createBufferStream();
      const code = await runCli(dc.args, { cwd: proj, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1, `expected failure for dangling case ${idx}`);
      assert.match(err.toString(), /Error \[init\]/);
      assert.match(err.toString(), /symbolic link/i);
      assert.equal(existsSync(danglingTarget), false, 'dangling symlink target must never be created');
      assert.equal(existsSync(path.join(proj, 'docs', 'pages', 'index.md')), false);
    }

    // 3. Symlinked ancestor and leaf directories (docs, docs/pages, docs/posts, .agents, .agents/skills, .agents/skills/gutendocs, targetDir, relative intermediate)
    const dirCases = [
      { args: ['init'], setup: (p) => symlinkSync(outsideDir, path.join(p, 'docs')) },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, 'docs'), { recursive: true });
          symlinkSync(outsideDir, path.join(p, 'docs', 'pages'));
        },
      },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, 'docs'), { recursive: true });
          symlinkSync(outsideDir, path.join(p, 'docs', 'posts'));
        },
      },
      { args: ['init'], setup: (p) => symlinkSync(outsideDir, path.join(p, '.agents')) },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, '.agents'), { recursive: true });
          symlinkSync(outsideDir, path.join(p, '.agents', 'skills'));
        },
      },
      {
        args: ['init'],
        setup: (p) => {
          mkdirSync(path.join(p, '.agents', 'skills'), { recursive: true });
          symlinkSync(outsideDir, path.join(p, '.agents', 'skills', 'gutendocs'));
        },
      },
      { args: ['init', 'linked-target'], setup: (p) => symlinkSync(outsideDir, path.join(p, 'linked-target')) },
      {
        args: ['init', path.join('linked-mid', 'nested')],
        setup: (p) => symlinkSync(outsideDir, path.join(p, 'linked-mid')),
      },
      {
        args: (p) => ['init', path.join(p, '..docs', 'sub')],
        setup: (p) => symlinkSync(outsideDir, path.join(p, '..docs')),
      },
    ];
    for (const [idx, dc] of dirCases.entries()) {
      const proj = path.join(root, `dir-link-${idx}`);
      mkdirSync(proj, { recursive: true });
      dc.setup(proj);

      const err = createBufferStream();
      const cliArgs = typeof dc.args === 'function' ? dc.args(proj) : dc.args;
      const code = await runCli(cliArgs, { cwd: proj, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1, `expected failure for symlinked dir case ${idx}`);
      assert.match(err.toString(), /Error \[init\]/);
      assert.match(err.toString(), /symbolic link/i);
      assert.equal(existsSync(path.join(outsideDir, '.gitignore')), false);
      assert.equal(existsSync(path.join(outsideDir, 'pages')), false);
      assert.equal(existsSync(path.join(outsideDir, 'gutendocs')), false);
      assert.equal(existsSync(path.join(proj, '.gitignore')), false);
    }

    // Parent-relative traversal through a sibling symlink
    const relParent = path.join(root, 'rel-parent');
    const relChild = path.join(relParent, 'child');
    mkdirSync(relChild, { recursive: true });
    symlinkSync(outsideDir, path.join(relParent, 'sibling-link'));
    const relErr = createBufferStream();
    const relCode = await runCli(['init', path.join('..', 'sibling-link', 'nested')], {
      cwd: relChild,
      stdout: createBufferStream(),
      stderr: relErr,
    });
    assert.equal(relCode, 1);
    assert.match(relErr.toString(), /Error \[init\]/);
    assert.match(relErr.toString(), /symbolic link/i);
    assert.equal(existsSync(path.join(outsideDir, 'nested')), false);

    // Symlinked cwd itself (no directory arg and explicit ".")
    const symlinkedCwd = path.join(root, 'cwd-is-symlink');
    symlinkSync(outsideDir, symlinkedCwd);
    for (const args of [['init'], ['init', '.']]) {
      const cwdErr = createBufferStream();
      const cwdCode = await runCli(args, { cwd: symlinkedCwd, stdout: createBufferStream(), stderr: cwdErr });
      assert.equal(cwdCode, 1);
      assert.match(cwdErr.toString(), /symbolic link/i);
      assert.equal(existsSync(path.join(outsideDir, '.gitignore')), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs init appends missing .gitignore rules byte-preservingly and copies exact bundled skill bytes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-preserve-'));
  try {
    // 1. Fresh init copies exact bytes of bundled skills/gutendocs/SKILL.md and preserves customized skill on re-run
    const freshDir = path.join(root, 'fresh');
    mkdirSync(freshDir, { recursive: true });
    assert.equal(await runCli(['init'], { cwd: freshDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);

    const bundledSkillBytes = readFileSync(path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md'));
    const writtenSkillPath = path.join(freshDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    assert.deepEqual(readFileSync(writtenSkillPath), bundledSkillBytes);

    const customSkillBytes = Buffer.from('---\nname: gutendocs\n---\r\nCustom team rules.\r\n', 'utf8');
    const customConfigBytes = Buffer.from('{\r\n  "version": 1,\r\n  "title":   "Custom Spacing"\r\n}\r\n', 'utf8');
    const customIndexBytes = Buffer.from('---\r\ntitle: Custom Home\r\n---\r\n\r\nKeep CRLF bytes.\r\n', 'utf8');
    const unrelatedReadmeBytes = Buffer.from('# Unrelated README\r\nDo not touch.\n', 'utf8');
    const unrelatedDocBytes = Buffer.from('---\ntitle: Extra\n---\n\nExtra doc.\n', 'utf8');
    const configPath = path.join(freshDir, 'gutendocs.json');
    const indexPath = path.join(freshDir, 'docs', 'pages', 'index.md');
    const readmePath = path.join(freshDir, 'README.md');
    const extraDocPath = path.join(freshDir, 'docs', 'pages', 'custom.md');

    writeFileSync(writtenSkillPath, customSkillBytes);
    writeFileSync(configPath, customConfigBytes);
    writeFileSync(indexPath, customIndexBytes);
    writeFileSync(readmePath, unrelatedReadmeBytes);
    writeFileSync(extraDocPath, unrelatedDocBytes);

    assert.equal(await runCli(['init'], { cwd: freshDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(writtenSkillPath), customSkillBytes);
    assert.deepEqual(readFileSync(configPath), customConfigBytes);
    assert.deepEqual(readFileSync(indexPath), customIndexBytes);
    assert.deepEqual(readFileSync(readmePath), unrelatedReadmeBytes);
    assert.deepEqual(readFileSync(extraDocPath), unrelatedDocBytes);

    // 2. .gitignore with CRLF + arbitrary raw bytes preserved verbatim, adding only missing rules
    const crlfDir = path.join(root, 'crlf');
    mkdirSync(crlfDir, { recursive: true });
    const rawPrior = Buffer.concat([
      Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0d, 0x0a]),
      Buffer.from('node_modules/\r\ndist/\r\n', 'utf8'),
    ]);
    const crlfGitignore = path.join(crlfDir, '.gitignore');
    writeFileSync(crlfGitignore, rawPrior);

    assert.equal(await runCli(['init'], { cwd: crlfDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    const afterCrlf = readFileSync(crlfGitignore);
    assert.deepEqual(afterCrlf.subarray(0, rawPrior.length), rawPrior, 'prior bytes must stay verbatim');
    assert.deepEqual(afterCrlf.subarray(rawPrior.length), Buffer.from('.gutendocs/\n', 'utf8'));

    // Re-run is completely idempotent (no duplicate rules or rewrites)
    const outIdempotent = createBufferStream();
    assert.equal(await runCli(['init'], { cwd: crlfDir, stdout: outIdempotent, stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(crlfGitignore), afterCrlf);
    assert.match(outIdempotent.toString(), /Preserved:.*\.gitignore/);

    // 3. .gitignore without trailing newline prepends single \n before appending
    const noNewlineDir = path.join(root, 'no-newline');
    mkdirSync(noNewlineDir, { recursive: true });
    const noNewlinePath = path.join(noNewlineDir, '.gitignore');
    writeFileSync(noNewlinePath, Buffer.from('node_modules/', 'utf8'));
    assert.equal(await runCli(['init'], { cwd: noNewlineDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(noNewlinePath), Buffer.from('node_modules/\ndist/\n.gutendocs/\n', 'utf8'));

    // 4. Empty existing .gitignore appends rules without leading blank line
    const emptyDir = path.join(root, 'empty-gitignore');
    mkdirSync(emptyDir, { recursive: true });
    const emptyPath = path.join(emptyDir, '.gitignore');
    writeFileSync(emptyPath, Buffer.alloc(0));
    assert.equal(await runCli(['init'], { cwd: emptyDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(emptyPath), Buffer.from('dist/\n.gutendocs/\n', 'utf8'));

    // 5. Only .gutendocs/ present appends only dist/ verbatim
    const onlyCacheDir = path.join(root, 'only-gutendocs');
    mkdirSync(onlyCacheDir, { recursive: true });
    const onlyCachePath = path.join(onlyCacheDir, '.gitignore');
    const onlyCachePrior = Buffer.from('node_modules/\r\n.gutendocs/\r\n', 'utf8');
    writeFileSync(onlyCachePath, onlyCachePrior);
    assert.equal(await runCli(['init'], { cwd: onlyCacheDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(
      readFileSync(onlyCachePath),
      Buffer.concat([onlyCachePrior, Buffer.from('dist/\n', 'utf8')]),
    );

    // 6. Both rules present without trailing newline stays untouched byte-for-byte
    const bothNoLfDir = path.join(root, 'both-no-lf');
    mkdirSync(bothNoLfDir, { recursive: true });
    const bothNoLfPath = path.join(bothNoLfDir, '.gitignore');
    const bothNoLfBytes = Buffer.from('dist/\n.gutendocs/', 'utf8');
    writeFileSync(bothNoLfPath, bothNoLfBytes);
    assert.equal(await runCli(['init'], { cwd: bothNoLfDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(bothNoLfPath), bothNoLfBytes);

    // 7. Commented # dist/ does not satisfy dist/ rule
    const commentDir = path.join(root, 'commented-dist');
    mkdirSync(commentDir, { recursive: true });
    const commentPath = path.join(commentDir, '.gitignore');
    const commentPrior = Buffer.from('# dist/\n', 'utf8');
    writeFileSync(commentPath, commentPrior);
    assert.equal(await runCli(['init'], { cwd: commentDir, stdout: createBufferStream(), stderr: createBufferStream() }), 0);
    assert.deepEqual(readFileSync(commentPath), Buffer.from('# dist/\ndist/\n.gutendocs/\n', 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('edit, build, and deploy all consume the exact same resolved optional paths from gutendocs.json', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-shared-paths-'));
  try {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'Shared Paths',
          paths: {
            docs: 'content/manual',
            plugins: 'wp/plugins',
            themes: 'wp/themes',
            blocks: 'ext/blocks',
            output: 'build/site',
          },
          deploy: {
            default: { plugin: 'folder', options: { path: '../published' } },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    let editPaths = null;
    let buildPaths = null;
    let deployPaths = null;

    const editOut = createBufferStream();
    const editErr = createBufferStream();
    const editCode = await runCli(['edit', '--no-open'], {
      cwd: dir,
      stdout: editOut,
      stderr: editErr,
      editDeps: {
        waitForSignal: false,
        startSession: async ({ config }) => {
          editPaths = config.paths;
          return {
            mode: 'edit',
            playgroundOrigin: 'http://127.0.0.1:4321',
            networkOrigin: 'http://dev-1:4321',
            playgroundPort: 4321,
            wordpressVersion: '6.9.1',
            importedCount: 1,
            keyToPostId: {},
            warnings: [],
            exitPromise: new Promise(() => {}),
            stop: async () => {},
          };
        },
      },
    });
    assert.equal(editCode, 0, editErr.toString());
    assert.match(editOut.toString(), /Local:\s+http:\/\/127\.0\.0\.1:4321/);
    assert.match(editOut.toString(), /Network:\s+http:\/\/dev-1:4321/);

    const buildCode = await runCli(['build', '--include-drafts'], {
      cwd: dir,
      stdout: createBufferStream(),
      stderr: createBufferStream(),
      buildHandler: async ({ config, includeDrafts }) => {
        buildPaths = config.paths;
        assert.equal(includeDrafts, true);
      },
    });
    assert.equal(buildCode, 0);

    const deployCode = await runCli(['deploy', '--dry-run', '--skip-build'], {
      cwd: dir,
      stdout: createBufferStream(),
      stderr: createBufferStream(),
      deployHandler: async ({ config, target, dryRun, skipBuild }) => {
        deployPaths = config.paths;
        assert.equal(target, 'default');
        assert.equal(dryRun, true);
        assert.equal(skipBuild, true);
      },
    });
    assert.equal(deployCode, 0);

    assert.deepEqual(editPaths, buildPaths);
    assert.deepEqual(buildPaths, deployPaths);
    assert.ok(editPaths.docs.endsWith(path.join('content', 'manual')));
    assert.ok(editPaths.output.endsWith(path.join('build', 'site')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeCliText and formatCliError never leak launch tokens or cookies', () => {
  const leaked =
    'Failed opening http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456 with gutendocs_gateway_session=supersecretcookie';
  const redacted = sanitizeCliText(leaked);
  assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(redacted, /supersecretcookie/);
  assert.match(redacted, /#\[REDACTED\]/);
  assert.match(redacted, /gutendocs_gateway_session=\[REDACTED\]/);

  const err = new Error(leaked);
  err.stage = 'playground';
  err.hint = 'Use a fresh link';
  const formatted = formatCliError(err);
  assert.doesNotMatch(formatted, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(formatted, /supersecretcookie/);
  assert.match(formatted, /Error \[playground\]/);
  assert.match(formatted, /Fix: Use a fresh link/);
});

test('gutendocs deploy supports direct folder path without gutendocs.json and sole-target inference', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cli-deploy-direct-'));
  const projectDir = path.join(dir, 'project');
  const directDest = path.join(dir, 'published-out');
  const soleDest = path.join(dir, 'prod-out');
  try {
    const outDir = path.join(projectDir, 'dist');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, 'index.html'), '<h1>Direct Deploy</h1>\n', 'utf8');

    const { createBuildManifest } = await import('../../src/deploy/index.js');
    await createBuildManifest({
      projectRoot: projectDir,
      outputDir: outDir,
      wordpressVersion: '6.9.1',
      preview: false,
    });

    // 1. Direct folder path works with zero gutendocs.json
    const outDirect = createBufferStream();
    const errDirect = createBufferStream();
    const codeDirect = await runCli(['deploy', '../published-out', '--skip-build'], {
      cwd: projectDir,
      stdout: outDirect,
      stderr: errDirect,
    });
    assert.equal(codeDirect, 0, errDirect.toString());
    assert.match(outDirect.toString(), /Deployed target "[^"]*published-out" \(folder\): 1 files/);
    assert.equal(readFileSync(path.join(directDest, 'index.html'), 'utf8'), '<h1>Direct Deploy</h1>\n');

    // 2. Sole configured target is inferred automatically when target is omitted
    writeFileSync(
      path.join(projectDir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'Sole Target',
          deploy: {
            production: { plugin: 'folder', options: { path: '../prod-out' } },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const outSole = createBufferStream();
    const errSole = createBufferStream();
    const codeSole = await runCli(['deploy', '--skip-build'], {
      cwd: projectDir,
      stdout: outSole,
      stderr: errSole,
    });
    assert.equal(codeSole, 0, errSole.toString());
    assert.match(outSole.toString(), /Deployed target "production" \(folder\): 1 files/);
    assert.equal(readFileSync(path.join(soleDest, 'index.html'), 'utf8'), '<h1>Direct Deploy</h1>\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs deploy integrates directly with merged GD-10 src/deploy/index.js using resolved paths', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cli-deploy-gd10-'));
  const projectDir = path.join(dir, 'project');
  const destDir = path.join(dir, 'published-out');
  try {
    const outDir = path.join(projectDir, 'build', 'site');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, 'index.html'), '<h1>Hello</h1>\n', 'utf8');

    const { createBuildManifest } = await import('../../src/deploy/index.js');
    await createBuildManifest({
      projectRoot: projectDir,
      outputDir: outDir,
      wordpressVersion: '6.9.1',
      preview: false,
    });

    writeFileSync(
      path.join(projectDir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'Deploy Integration',
          paths: { output: 'build/site' },
          deploy: {
            default: { plugin: 'folder', options: { path: '../published-out' } },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['deploy', '--skip-build'], { cwd: projectDir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.match(out.toString(), /Deployed target "default" \(folder\): 1 files/);
    assert.equal(readFileSync(path.join(destDir, 'index.html'), 'utf8'), '<h1>Hello</h1>\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs deploy without --skip-build invokes the default build callback before deploying', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cli-deploy-default-build-'));
  const projectDir = path.join(dir, 'project');
  const destDir = path.join(dir, 'published-out');
  try {
    const outDir = path.join(projectDir, 'build', 'site');
    const pagesDir = path.join(projectDir, 'content', 'manual', 'pages');
    mkdirSync(outDir, { recursive: true });
    mkdirSync(pagesDir, { recursive: true });
    writeFileSync(path.join(outDir, 'index.html'), '<h1>Prebuilt</h1>\n', 'utf8');
    // Broken internal link causes runBuild to fail during validateContentGraph before Playground boots
    writeFileSync(
      path.join(pagesDir, 'index.md'),
      '---\ntitle: Home\n---\n\nSee [Broken](./does-not-exist.md).\n',
      'utf8',
    );

    const { createBuildManifest } = await import('../../src/deploy/index.js');
    await createBuildManifest({
      projectRoot: projectDir,
      outputDir: outDir,
      wordpressVersion: '6.9.1',
      preview: false,
    });

    writeFileSync(
      path.join(projectDir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          title: 'Default Build Deploy',
          paths: { docs: 'content/manual', output: 'build/site' },
          deploy: {
            default: { plugin: 'folder', options: { path: '../published-out' } },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const outNoSkip = createBufferStream();
    const errNoSkip = createBufferStream();
    const codeNoSkip = await runCli(['deploy'], { cwd: projectDir, stdout: outNoSkip, stderr: errNoSkip });
    assert.equal(codeNoSkip, 1, 'default deploy must run build and fail when build validation fails');
    assert.match(errNoSkip.toString(), /Error \[validate\]/);
    assert.match(errNoSkip.toString(), /Checking project and content/);
    assert.match(errNoSkip.toString(), /does-not-exist\.md/);
    assert.equal(existsSync(destDir), false, 'failed default build must block deploy');

    const outSkip = createBufferStream();
    const errSkip = createBufferStream();
    const codeSkip = await runCli(['deploy', '--skip-build'], {
      cwd: projectDir,
      stdout: outSkip,
      stderr: errSkip,
    });
    assert.equal(codeSkip, 0, errSkip.toString());
    assert.equal(readFileSync(path.join(destDir, 'index.html'), 'utf8'), '<h1>Prebuilt</h1>\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs deploy rejects retired --delete flag before build or transfer with migration guidance', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cli-deploy-delete-'));
  try {
    const projectDir = path.join(dir, 'project');
    const destDir = path.join(dir, 'published-out');
    mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHi.\n', 'utf8');

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['deploy', '../published-out', '--delete'], {
      cwd: projectDir,
      stdout: out,
      stderr: err,
    });
    assert.equal(code, 1);
    assert.match(err.toString(), /--delete.*retired/i);
    assert.match(err.toString(), /--no-delete/);
    assert.equal(existsSync(destDir), false, 'rejected --delete must not create or touch destination');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
