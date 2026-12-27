import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBuildArgs } from '../../src/cli/commands/build.js';
import { parseEditArgs, parseInteractiveArgs, parsePreviewArgs } from '../../src/cli/commands/edit.js';
import { initializeProject, refreshBundledSkill } from '../../src/cli/commands/init.js';
import { formatCliError, runCli } from '../../src/cli/index.js';
import { createProgress } from '../../src/cli/progress.js';
import { loadConfig } from '../../src/config/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const HAS_NODE_MODULES = existsSync(path.join(REPO_ROOT, 'node_modules', 'parse5'));
const HAS_BUILD_DEPS =
  HAS_NODE_MODULES
  && existsSync(path.join(REPO_ROOT, 'node_modules', 'pagefind'))
  && existsSync(path.join(REPO_ROOT, 'node_modules', 'sharp'));

function createCapturingStream({ isTTY = false } = {}) {
  const chunks = [];
  return {
    isTTY,
    chunks,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    toString() {
      return chunks.join('');
    },
  };
}

function createTempProject(extraConfig = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-progress-wiring-'));
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'My Docs',
        wordpress: '7.2',
        ...extraConfig,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    '---\ntitle: Home\n---\n\nHello Gutendocs.\n',
    'utf8',
  );
  return dir;
}

async function captureProcessStderr(fn) {
  let text = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    text += String(chunk);
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr: text };
  } finally {
    process.stderr.write = origWrite;
  }
}

test('real CLI spawn emits immediate stderr heading before heavy imports', async () => {
  const dir = createTempProject();
  try {
    const measureFirstStderrLine = (args) =>
      new Promise((resolve, reject) => {
        const startedAt = performance.now();
        let firstByteMs = null;
        let stderr = '';
        let signaled = false;
        let killTimer = null;
        const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
          cwd: dir,
          env: { ...process.env, LANG: 'en_US.UTF-8', CI: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stderr.on('data', (chunk) => {
          if (firstByteMs === null) firstByteMs = performance.now() - startedAt;
          stderr += chunk.toString('utf8');
          if (!signaled && stderr.includes('\n')) {
            signaled = true;
            try { child.kill('SIGINT'); } catch {}
            killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
            killTimer.unref?.();
          }
        });
        child.on('error', (err) => {
          if (killTimer) clearTimeout(killTimer);
          reject(err);
        });
        child.on('close', (code) => {
          if (killTimer) clearTimeout(killTimer);
          resolve({ firstByteMs, stderr, code });
        });
      });

    const buildRun = await measureFirstStderrLine(['build']);
    assert.ok(buildRun.firstByteMs !== null);
    assert.ok(buildRun.stderr.startsWith('==> Building My Docs\n'), `Got:\n${buildRun.stderr}`);
    assert.ok(buildRun.firstByteMs < 1500);

    const previewRun = await measureFirstStderrLine(['preview', '--no-open']);
    assert.ok(previewRun.firstByteMs !== null);
    assert.ok(previewRun.stderr.startsWith('==> Starting preview for My Docs\n'), `Got:\n${previewRun.stderr}`);
    assert.ok(previewRun.firstByteMs < 1500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('arg parsers and help text cover -q/--quiet, build --output, loopback edit/preview defaults, and 6 commands', async () => {
  assert.deepEqual(parseBuildArgs(['--output', '../site', '--include-drafts', '-q']), {
    output: '../site',
    includeDrafts: true,
    quiet: true,
  });
  assert.deepEqual(parseBuildArgs(['--output=../out', '--quiet']), {
    output: '../out',
    includeDrafts: false,
    quiet: true,
  });
  assert.deepEqual(parseEditArgs(['--no-open', '-q', '--port', '4321']), {
    host: '127.0.0.1',
    port: 4321,
    openBrowser: false,
    quiet: true,
  });
  assert.deepEqual(parsePreviewArgs(['--no-open', '-q', '--port', '4322']), {
    host: '127.0.0.1',
    port: 4322,
    openBrowser: false,
    quiet: true,
  });
  const previewUsage = 'Usage: gutendocs preview [--host HOST] [--port N] [--no-open] [-q|--quiet]';
  for (const flag of ['--not-a-flag', '--include-drafts']) {
    assert.throws(
      () => parsePreviewArgs([flag]),
      (err) => err?.stage === 'cli' && err.message === `Unknown option for "preview": ${flag}` && err.hint === previewUsage,
    );
  }
  assert.equal(parseInteractiveArgs(['--host', '127.0.0.1'], 'preview').hasExplicitHost, true);
  assert.equal(parseInteractiveArgs([], 'preview').hasExplicitHost, false);
  assert.throws(() => parsePreviewArgs(['--port', '70000']), (err) => err.stage === 'cli');
  assert.throws(() => parsePreviewArgs(['--host']), (err) => err.stage === 'cli');

  const out = createCapturingStream();
  assert.equal(await runCli(['--help'], { stdout: out, stderr: createCapturingStream() }), 0);
  assert.match(out.toString(), /build \[--output <folder>\] \[--include-drafts\] \[-q\|--quiet\]/);
  assert.match(out.toString(), /edit \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/);
  assert.match(out.toString(), /preview \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/);
  assert.doesNotMatch(out.toString(), /^\s+update-wordpress\b/m);
  assert.doesNotMatch(out.toString(), /^\s+deploy\b/m);

  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-help-tty-'));
  try {
    for (const cmd of ['init', 'edit', 'check', 'build', 'preview']) {
      for (const flag of ['--help', '-h']) {
        const cmdOut = createCapturingStream();
        const cmdErr = createCapturingStream({ isTTY: true });
        assert.equal(
          await runCli([cmd, flag], { cwd: emptyDir, stdout: cmdOut, stderr: cmdErr, env: { LANG: 'en_US.UTF-8' } }),
          0,
        );
        assert.equal(cmdErr.toString(), '');
        if (cmd === 'build' || cmd === 'edit' || cmd === 'preview') {
          assert.match(cmdOut.toString(), /-q, --quiet/);
        }
        if (cmd === 'edit' || cmd === 'preview') {
          assert.match(cmdOut.toString(), /default: 127\.0\.0\.1/);
        }
      }
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('runCli wires build, quiet, signals (130/143), warnings, and stdout compatibility', async () => {
  const dir = createTempProject();
  try {
    const buildOut = createCapturingStream();
    const buildErr = createCapturingStream({ isTTY: true });
    const buildCode = await runCli(['build', '--include-drafts'], {
      cwd: dir,
      stdout: buildOut,
      stderr: buildErr,
      env: { LANG: 'en_US.UTF-8' },
      buildHandler: async ({ progress, stdout }) => {
        progress.done();
        progress.start('render', 'Rendering pages', { current: 0, total: 2 });
        progress.warn('Warning: docs/pages/index.md:1:1: [alias-link] Use canonical.');
        progress.update({ current: 2, total: 2 });
        progress.done();
        stdout.write('Built 2 pages, 0 assets, indexed 2 pages -> dist/ (preview: includes drafts)\n');
      },
    });
    assert.equal(buildCode, 0);
    assert.equal(buildOut.toString(), 'Built 2 pages, 0 assets, indexed 2 pages -> dist/ (preview: includes drafts)\n');
    assert.doesNotMatch(buildErr.toString(), /\x1b|\r/);
    assert.match(buildErr.toString(), /==> Building My Docs \(including drafts\)/);
    assert.match(buildErr.toString(), /    - Rendering pages  2 \/ 2\n/);
    assert.match(buildErr.toString(), /Warning: docs\/pages\/index\.md:1:1: \[alias-link\] Use canonical\./);
    assert.doesNotMatch(buildErr.toString(), /Next: gutendocs preview/);

    // Quiet mode suppresses progress chrome, preserves warnings + stdout summary
    const quietOut = createCapturingStream();
    const quietErr = createCapturingStream({ isTTY: true });
    const quietCode = await runCli(['build', '-q'], {
      cwd: dir,
      stdout: quietOut,
      stderr: quietErr,
      env: { LANG: 'en_US.UTF-8' },
      buildHandler: async ({ progress, stdout }) => {
        progress.warn('Warning: Keep me in quiet mode');
        progress.done();
        stdout.write('Built 1 page, 0 assets, indexed 1 page -> dist/\n');
      },
    });
    assert.equal(quietCode, 0);
    assert.equal(quietErr.toString(), 'Warning: Keep me in quiet mode\n');
    assert.equal(quietOut.toString(), 'Built 1 page, 0 assets, indexed 1 page -> dist/\n');

    // SIGINT (130) and SIGTERM (143) cancel synchronously with clear output and detach listeners
    for (const [sigName, expectedCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      const sigTarget = new EventEmitter();
      const sigErr = createCapturingStream({ isTTY: true });
      let sawAbort = false;
      let syncCancelled = false;
      let syncListenersCleared = false;
      let chunksAfterFirst = -1;
      let chunksAfterSecond = -1;
      const code = await runCli(['build'], {
        cwd: dir,
        stdout: createCapturingStream(),
        stderr: sigErr,
        env: { LANG: 'en_US.UTF-8' },
        signalTarget: sigTarget,
        buildHandler: async ({ signal }) => {
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              sawAbort = true;
              syncCancelled = sigErr.toString().includes('Cancelled');
              syncListenersCleared =
                sigTarget.listenerCount('SIGINT') === 0 && sigTarget.listenerCount('SIGTERM') === 0;
              chunksAfterFirst = sigErr.chunks.length;
              sigTarget.emit(sigName);
              chunksAfterSecond = sigErr.chunks.length;
              resolve();
            });
            queueMicrotask(() => sigTarget.emit(sigName));
          });
          throw Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
        },
      });
      assert.equal(code, expectedCode);
      assert.equal(sawAbort, true);
      assert.equal(syncCancelled, true);
      assert.equal(syncListenersCleared, true);
      assert.equal(chunksAfterSecond, chunksAfterFirst);
      assert.doesNotMatch(sigErr.toString(), /\x1b|\r|Error \[/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('src/cli/browser.js stays minimal and does not import src/playground', () => {
  const browserSrc = readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'browser.js'), 'utf8');
  assert.doesNotMatch(browserSrc, /playground/);
  assert.doesNotMatch(browserSrc, /detectReachableHost/);
});

test('initializeProject and refreshBundledSkill follow Workflows 1, 2, and 11 safely', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-wf-'));
  try {
    const proj = path.join(root, 'my-handbook');
    const first = initializeProject({ cwd: root, directory: 'my-handbook' });
    assert.equal(first.targetDir, proj);
    assert.equal(existsSync(path.join(proj, 'gutendocs.json')), false, 'init must not create gutendocs.json');
    assert.equal(existsSync(path.join(proj, 'docs', 'pages', 'index.md')), true);
    assert.equal(existsSync(path.join(proj, 'docs', 'posts')), true);

    const bundledBytes = readFileSync(path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md'));
    const bundledSha = createHash('sha256').update(bundledBytes).digest('hex');
    const skillPath = path.join(proj, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    const statePath = path.join(proj, '.gutendocs', 'skill-state.json');

    assert.deepEqual(readFileSync(skillPath), bundledBytes);
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), { version: 1, sha256: bundledSha });

    assert.equal(refreshBundledSkill(proj), 'unchanged');

    const priorBytes = Buffer.from('# Old bundled skill\n', 'utf8');
    const priorSha = createHash('sha256').update(priorBytes).digest('hex');
    writeFileSync(skillPath, priorBytes);
    writeFileSync(statePath, JSON.stringify({ version: 1, sha256: priorSha }));
    assert.equal(refreshBundledSkill(proj), 'updated');
    assert.deepEqual(readFileSync(skillPath), bundledBytes);
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), { version: 1, sha256: bundledSha });

    const customBytes = Buffer.from('# Custom team skill\n', 'utf8');
    writeFileSync(skillPath, customBytes);
    assert.equal(refreshBundledSkill(proj), 'preserved');
    assert.deepEqual(readFileSync(skillPath), customBytes);

    rmSync(skillPath);
    assert.equal(refreshBundledSkill(proj), 'missing');
    assert.equal(existsSync(skillPath), false);

    const external = path.join(root, 'external.md');
    writeFileSync(external, priorBytes);
    writeFileSync(statePath, JSON.stringify({ version: 1, sha256: priorSha }));
    symlinkSync(external, skillPath);
    assert.equal(refreshBundledSkill(proj), 'preserved');
    assert.deepEqual(readFileSync(external), priorBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('formatCliError redacts secrets and private paths across fields', () => {
  const projectRoot = '/tmp/my-docs-project';
  const env = { DEPLOY_SECRET_TOKEN: 'envSecretVal999' };

  const privateErr = new Error(
    'Failed http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456 with https://alice:s3cr3tPass@host.example/repo?token=querySecret456 at /tmp/my-docs-project/node_modules/@wp-playground/cli/index.js using envSecretVal999',
  );
  privateErr.stage = 'playground\x1b[31m\nfake';
  privateErr.target = 'https://bob:targetPass@host.example/site';
  privateErr.key = 'pages/index?token=keySecret789';
  privateErr.path = '/home/alice/.ssh/id_ed25519';
  privateErr.hint = 'Check /home/alice/.ssh/id_rsa with envSecretVal999\x1b[0m';

  const formatted = formatCliError(privateErr, { env, projectRoot });
  for (const leaked of [
    'abcdefghijklmnopqrstuvwxyz123456',
    's3cr3tPass',
    'querySecret456',
    'targetPass',
    'keySecret789',
    'envSecretVal999',
    '/home/alice/.ssh',
    'node_modules/@wp-playground/cli',
    '\x1b',
  ]) {
    assert.ok(!formatted.includes(leaked), `formatCliError leaked "${leaked}"`);
  }
  assert.match(formatted, /^Error \[playground fake\] \(/);
  assert.match(formatted, /path=<ssh>/);
  assert.match(formatted, /<dependency>/);
});

test(
  'runBuild() stays silent without progress and emits stages with progress',
  { skip: !HAS_BUILD_DEPS && 'requires node_modules (parse5/sharp/pagefind) to import src/build/index.js' },
  async () => {
    const { runBuild } = await import('../../src/build/index.js');
    const dir = createTempProject();
    try {
      const config = loadConfig(dir);
      // Seed a real alias-link warning so runBuild exercises warning routing both with and without progress.
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\naliases:\n  - /old-home/\n---\n\nSee [old](/old-home/).\n',
        'utf8',
      );
      const mockStartSession = async () => ({
        mode: 'build',
        playgroundOrigin: 'http://127.0.0.1:43210',
        wordpressVersion: '7.2',
        stop: async () => {},
      });
      const mockFetch = async () => ({
        status: 200,
        headers: { get: () => null },
        text: async () => '<!doctype html><html><head><title>Home</title></head><body><main><h1>Home</h1><p>Hello.</p></main></body></html>',
      });

      const errBuf = createCapturingStream({ isTTY: false });
      const silentBuild = await captureProcessStderr(() =>
        runBuild({ config, stdout: createCapturingStream(), stderr: errBuf, startSession: mockStartSession, fetchImpl: mockFetch }),
      );
      assert.equal(silentBuild.stderr, '');
      assert.match(errBuf.toString(), /^Warning: docs\/pages\/index\.md:\d+:\d+: warning \[alias-link\] target="\/old-home\/"/);

      const progErr = createCapturingStream({ isTTY: false });
      const progress = createProgress({ stream: progErr, env: { LANG: 'en_US.UTF-8' } });
      await runBuild({ config, stdout: createCapturingStream(), stderr: createCapturingStream(), progress, startSession: mockStartSession, fetchImpl: mockFetch });
      assert.match(progErr.toString(), /- Checking project and content\n/);
      assert.match(progErr.toString(), /- Writing output\n/);
      assert.match(progErr.toString(), /✓ Writing output\n/);
      assert.match(progErr.toString(), /warning \[alias-link\] target="\/old-home\/"/);
      assert.doesNotMatch(progErr.toString(), /\x1b|\r/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
