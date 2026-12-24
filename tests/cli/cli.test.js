import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { formatCliError, runCli } from '../../src/cli/index.js';
import { redactSecrets, startEditGateway } from '../../src/playground/gateway.js';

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

  const verOut = execFileSync(process.execPath, [CLI_ENTRY, '--version'], { encoding: 'utf8' });
  assert.match(verOut.trim(), /^\d+\.\d+\.\d+/);

  // Executing through a symlink (as npm/npx .bin creates) must still run main cleanly
  const linkDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-bin-link-'));
  try {
    const symlinkPath = path.join(linkDir, 'gutendocs');
    symlinkSync(CLI_ENTRY, symlinkPath);
    const linkOut = execFileSync(process.execPath, [symlinkPath, '--version'], { encoding: 'utf8' });
    assert.equal(linkOut.trim(), verOut.trim());
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
  }
});

test('gutendocs init scaffolds minimal gutendocs.json, starter docs, skill, and .gitignore without clobbering existing files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-test-'));
  try {
    const projectDir = path.join(dir, 'my-docs');
    const out1 = createBufferStream();
    const err1 = createBufferStream();

    const code1 = await runCli(['init', 'my-docs'], { cwd: dir, stdout: out1, stderr: err1 });
    assert.equal(code1, 0);
    assert.equal(err1.toString(), '');

    // gutendocs.json contains ONLY version and title
    const rawCfg = JSON.parse(readFileSync(path.join(projectDir, 'gutendocs.json'), 'utf8'));
    assert.deepEqual(Object.keys(rawCfg).sort(), ['title', 'version']);
    assert.equal(rawCfg.version, 1);
    assert.equal(rawCfg.title, 'My Docs');

    // Starter docs with Markdown + callout, posts dir, skill, .gitignore
    const indexMd = readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8');
    assert.match(indexMd, /^---\ntitle: "My Docs"\n---/);
    assert.match(indexMd, /:::note\[/);
    assert.equal(statSync(path.join(projectDir, 'docs', 'posts')).isDirectory(), true);
    assert.equal(existsSync(path.join(projectDir, '.agents', 'skills', 'gutendocs', 'SKILL.md')), true);

    const gitignore = readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
    assert.match(gitignore, /^dist\/$/m);
    assert.match(gitignore, /^\.gutendocs\/$/m);

    // Modify existing files and re-run init -> existing files must be preserved!
    writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), '---\ntitle: Custom\n---\n\nKeep me.\n');
    writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/\ndist/\n');

    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli(['init'], { cwd: projectDir, stdout: out2, stderr: err2 });
    assert.equal(code2, 0);
    assert.match(
      readFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), 'utf8'),
      /Keep me\./,
    );
    const mergedGitignore = readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
    assert.match(mergedGitignore, /^node_modules\/$/m);
    assert.match(mergedGitignore, /^dist\/$/m);
    assert.match(mergedGitignore, /^\.gutendocs\/$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs init preflights file/dir collisions before writing any files', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-init-collision-'));
  try {
    writeFileSync(path.join(dir, 'docs'), 'blocking file', 'utf8');
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['init'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.match(err.toString(), /Error \[init\]/);
    assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false, 'must not partially write config on collision');
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
            wordpressVersion: '6.9.1',
            importedCount: 1,
            loginSecret: 'secret',
            stop: async () => {},
          };
        },
        startGateway: async () => ({
          issueLaunchLinks: () => ({
            localUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok_local',
            networkUrl: 'http://dev-1:4321/_gutendocs/launch#tok_net',
            browserUrl: 'http://127.0.0.1:4321/_gutendocs/launch#tok_browser',
          }),
          stop: async () => {},
        }),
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

test('explicit busy --port fails clearly with actionable error', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;

  try {
    const fakeSession = {
      mode: 'edit',
      loginSecret: 'a'.repeat(64),
      playgroundPort: 9999,
      playgroundOrigin: 'http://127.0.0.1:9999',
      homePostId: 100001,
    };

    await assert.rejects(
      () => startEditGateway({ session: fakeSession, host: '127.0.0.1', port: busyPort }),
      (err) => err.stage === 'gateway' && /already in use/i.test(err.message) && /--port/i.test(err.hint),
    );
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('redactSecrets and formatCliError never leak launch tokens or cookies', () => {
  const leaked =
    'Failed opening http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456 with gutendocs_gateway_session=supersecretcookie';
  const redacted = redactSecrets(leaked);
  assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(redacted, /supersecretcookie/);
  assert.match(redacted, /#\[REDACTED\]/);
  assert.match(redacted, /gutendocs_gateway_session=\[REDACTED\]/);

  const err = new Error(leaked);
  err.stage = 'gateway';
  err.hint = 'Use a fresh link';
  const formatted = formatCliError(err);
  assert.doesNotMatch(formatted, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(formatted, /supersecretcookie/);
  assert.match(formatted, /Error \[gateway\]/);
  assert.match(formatted, /Fix: Use a fresh link/);
});

test('gateway isolates loginSecret from proxied requests, enforces Host port, blocks PHP parse_str query variants, and strips content-encoding', async () => {
  const seenHeaders = [];
  const upstream = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (req.url === '/?gutendocs_internal_login=1' && req.method === 'POST') {
      assert.equal(req.headers['x-gutendocs-login-secret'], 'login-secret-only');
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'wordpress_logged_in_test=1; Path=/',
      });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    const gz = gzipSync(Buffer.from('Hello compressed upstream'));
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': String(gz.length),
    });
    res.end(gz);
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const gateway = await startEditGateway({
    session: {
      mode: 'edit',
      loginSecret: 'login-secret-only',
      proxySecret: 'proxy-secret-only',
      playgroundPort: upstreamPort,
      playgroundOrigin: `http://127.0.0.1:${upstreamPort}`,
      homePostId: 100001,
    },
    host: '127.0.0.1',
    port: 0,
  });

  try {
    const origin = gateway.localOrigin;

    // 1. Omitted Host port on non-80 gateway port must be rejected with 403
    const omittedPortStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: gateway.port,
          path: '/_gutendocs/launch',
          method: 'GET',
          headers: { Host: '127.0.0.1' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(omittedPortStatus, 403);

    // 2. Complete valid login handshake
    const { token } = gateway.issueLaunchUrl(origin);
    const loginRes = await fetch(`${origin}/_gutendocs/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const gwCookie = (loginRes.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(';')[0])
      .join('; ');

    // 3. PHP parse_str mangled query keys must be blocked with 403
    for (const bypassPath of [
      '/?gutendocs.internal_login=1',
      '/?gutendocs%20internal_login=1',
      '/?gutendocs[internal_login]=1',
      '/?gutendocs.health=1',
    ]) {
      const bypassRes = await fetch(`${origin}${bypassPath}`, {
        headers: { Cookie: gwCookie },
      });
      assert.equal(bypassRes.status, 403, `Expected 403 for ${bypassPath}`);
    }

    // 4. Normal proxied request MUST NOT carry loginSecret and MUST strip content-encoding
    const proxiedRes = await fetch(`${origin}/normal-page`, {
      headers: {
        Cookie: gwCookie,
        'X-Gutendocs-Login-Secret': 'forged',
      },
    });
    assert.equal(proxiedRes.status, 200);
    assert.equal(proxiedRes.headers.get('content-encoding'), null);
    assert.equal(await proxiedRes.text(), 'Hello compressed upstream');

    const normalCall = seenHeaders.find((h) => h.url === '/normal-page');
    assert.ok(normalCall);
    assert.equal(normalCall.headers['x-gutendocs-login-secret'], undefined);
    assert.equal(normalCall.headers['x-gutendocs-proxy-secret'], 'proxy-secret-only');
  } finally {
    await gateway.stop();
    await new Promise((resolve) => upstream.close(resolve));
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
