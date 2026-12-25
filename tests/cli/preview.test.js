import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/index.js';
import {
  createPreviewServer,
  normalizeSitePrefix,
  parsePreviewArgs,
  resolveSiteBasePath,
  runPreviewCommand,
  startPreviewServer,
} from '../../src/cli/commands/preview.js';
import { readPackageVersion } from '../../src/cli/version.js';
import { getSiteUrlBasePath, loadConfig } from '../../src/config/index.js';
import { collectInputInventory, createBuildManifest } from '../../src/deploy/manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const EXTRA_ROOTS = [path.join(REPO_ROOT, 'src', 'theme'), path.join(REPO_ROOT, 'src', 'blocks')];

async function stampFreshManifest(dir, { includeDrafts = false } = {}) {
  const cfg = loadConfig(dir);
  const inputInventory = collectInputInventory(cfg, {
    mode: includeDrafts ? 'drafts' : 'public',
    toolVersion: readPackageVersion(),
    extraRoots: EXTRA_ROOTS,
  });
  return createBuildManifest({
    projectRoot: cfg.projectRoot,
    outputDir: cfg.paths.output,
    wordpressVersion: '6.9.1',
    preview: includeDrafts,
    inputInventory,
  });
}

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

async function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-preview-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshotTree(rootDir, baseDir = rootDir, out = {}) {
  const entries = readdirSync(baseDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      out[rel] = 'dir';
      snapshotTree(rootDir, full, out);
    } else if (entry.isFile()) {
      const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
      out[rel] = `file:${digest}`;
    } else if (entry.isSymbolicLink()) {
      out[rel] = 'symlink';
    }
  }
  return out;
}

function createBuiltProject(dir, { outputRel = 'dist', files = {}, configExtra = {}, manifest = null } = {}) {
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello.\n', 'utf8');

  const cfg = {
    version: 1,
    title: 'Preview Test Site',
    ...configExtra,
  };
  if (outputRel !== 'dist') {
    cfg.paths = { ...(cfg.paths || {}), output: outputRel };
  }
  writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify(cfg, null, 2), 'utf8');

  const outputDir = path.join(dir, ...outputRel.split('/'));
  if (files !== null) {
    mkdirSync(outputDir, { recursive: true });
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(outputDir, ...relPath.split('/'));
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
  }

  if (manifest !== null) {
    const manifestPath = path.join(dir, '.gutendocs', 'build-manifest.json');
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    const raw = typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2);
    writeFileSync(manifestPath, raw, 'utf8');
  }

  return { outputDir };
}

function rawHttpRequest({ host = '127.0.0.1', port, method = 'GET', path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method,
        path: reqPath,
        headers: {
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body,
            text: body.toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function rawTcpHttpRequest({ host = '127.0.0.1', port, requestLine }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const chunks = [];
    socket.setTimeout(5000);
    socket.on('timeout', () => {
      socket.destroy(new Error(`Timed out waiting for TCP response to ${JSON.stringify(requestLine)}`));
    });
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(`${requestLine}\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
      const bodyText = sepIdx === -1 ? '' : raw.slice(sepIdx + 4);
      const [statusLine = '', ...headerLines] = head.split('\r\n');
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
      resolve({
        statusCode: match ? Number(match[1]) : 0,
        statusLine,
        rawHeaders: headerLines.join('\r\n'),
        bodyText,
      });
    });
  });
}

function assertConnectionRefused(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Expected port ${port} on ${host} to be closed after shutdown`));
    });
    socket.once('error', (err) => {
      assert.equal(err.code, 'ECONNREFUSED');
      resolve();
    });
  });
}

test('preview server validates output dir and fresh manifest skips build with zero disk writes', async () => {
  await withTempDir(async (dir) => {
    // 1. Direct preview server rejects missing/empty/hidden-only/non-dir output
    createBuiltProject(dir, { files: null });
    assert.throws(() => createPreviewServer({ outputDir: path.join(dir, 'dist') }), /does not exist/i);

    const distDir = path.join(dir, 'dist');
    mkdirSync(distDir, { recursive: true });
    assert.throws(() => createPreviewServer({ outputDir: distDir }), /No built static files/i);

    writeFileSync(path.join(distDir, '.DS_Store'), 'junk', 'utf8');
    mkdirSync(path.join(distDir, 'empty-dir'), { recursive: true });
    assert.throws(() => createPreviewServer({ outputDir: distDir }), /No built static files/i);

    rmSync(distDir, { recursive: true, force: true });
    writeFileSync(distDir, 'not a directory', 'utf8');
    assert.throws(() => createPreviewServer({ outputDir: distDir }), /not a directory/i);

    // 2. Valid default dist/ with fresh build-manifest.json: zero build calls, zero disk mutation, no WordPress startup
    rmSync(distDir, { force: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(path.join(distDir, 'index.html'), '<h1>Default Dist</h1>\n', 'utf8');
    await stampFreshManifest(dir);

    const beforeDefault = snapshotTree(dir);
    const defaultOut = createBufferStream();
    const defaultErr = createBufferStream();
    let buildCalls = 0;
    const defaultSession = await runPreviewCommand({
      args: ['--host', '127.0.0.1', '--no-open'],
      cwd: dir,
      stdout: defaultOut,
      stderr: defaultErr,
      waitForSignal: false,
      buildHandler: async () => { buildCalls += 1; },
      openUrl: () => assert.fail('openUrl must not run with --no-open'),
    });
    try {
      assert.equal(buildCalls, 0, 'fresh output must skip build completely');
      assert.equal(defaultSession.rebuilt, false);
      assert.equal(defaultErr.toString(), '');
      assert.match(defaultOut.toString(), /serving dist\//);
      const res = await rawHttpRequest({ port: defaultSession.preview.port, path: '/' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.text, '<h1>Default Dist</h1>\n');
      assert.deepEqual(snapshotTree(dir), beforeDefault);
    } finally {
      await defaultSession.stop();
    }
  });

  // 3. Custom paths.output ("build/site") with fresh manifest and no dist/ directory present
  await withTempDir(async (dir) => {
    createBuiltProject(dir, {
      outputRel: 'build/site',
      files: { 'index.html': '<h1>Custom Output</h1>\n' },
    });
    await stampFreshManifest(dir);
    const beforeCustom = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    let buildCalls = 0;
    const session = await runPreviewCommand({
      args: ['--host', '127.0.0.1', '--no-open'],
      cwd: dir,
      stdout: out,
      stderr: err,
      waitForSignal: false,
      buildHandler: async () => { buildCalls += 1; },
      openUrl: () => assert.fail('openUrl must not run with --no-open'),
    });
    try {
      assert.equal(buildCalls, 0);
      assert.equal(err.toString(), '');
      assert.match(out.toString(), /serving build\/site\//);
      const res = await rawHttpRequest({ port: session.preview.port, path: '/' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.text, '<h1>Custom Output</h1>\n');
      assert.deepEqual(snapshotTree(dir), beforeCustom);
    } finally {
      await session.stop();
    }
  });
});

test('Workflow 8: preview lazily rebuilds once when missing, legacy, stale, same-size edited, theme/media changed, or mode switched, and fails closed on build error', async () => {
  await withTempDir(async (dir) => {
    createBuiltProject(dir, { files: null });
    const buildHistory = [];
    const fakeBuild = async ({ config, includeDrafts }) => {
      buildHistory.push({ includeDrafts });
      mkdirSync(config.paths.output, { recursive: true });
      writeFileSync(
        path.join(config.paths.output, 'index.html'),
        `<h1>Build #${buildHistory.length} (${includeDrafts ? 'drafts' : 'public'})</h1>\n`,
        'utf8',
      );
      await stampFreshManifest(dir, { includeDrafts });
    };

    // 1. Clean project (missing dist & manifest) -> triggers ONE lazy build
    const runOnce = async (extraArgs = []) => {
      const out = createBufferStream();
      const err = createBufferStream();
      const s = await runPreviewCommand({
        args: ['--host', '127.0.0.1', '--no-open', ...extraArgs],
        cwd: dir,
        stdout: out,
        stderr: err,
        waitForSignal: false,
        buildHandler: fakeBuild,
        openUrl: () => {},
      });
      return { s, out: out.toString(), err: err.toString() };
    };

    let r = await runOnce();
    try {
      assert.equal(buildHistory.length, 1);
      assert.equal(r.s.rebuilt, true);
      assert.equal(r.s.isDraftPreview, false);
      const res = await rawHttpRequest({ port: r.s.preview.port, path: '/' });
      assert.equal(res.text, '<h1>Build #1 (public)</h1>\n');
    } finally { await r.s.stop(); }

    // 2. Unchanged rerun -> ZERO rebuilds
    r = await runOnce();
    try {
      assert.equal(buildHistory.length, 1);
      assert.equal(r.s.rebuilt, false);
    } finally { await r.s.stop(); }

    // 3. New nested page -> rebuilds
    mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide', 'start.md'), '---\ntitle: Start\n---\nHello.\n', 'utf8');
    r = await runOnce();
    try { assert.equal(buildHistory.length, 2); } finally { await r.s.stop(); }

    // 4. Rename file -> rebuilds
    renameSync(path.join(dir, 'docs', 'pages', 'guide', 'start.md'), path.join(dir, 'docs', 'pages', 'guide', 'intro.md'));
    r = await runOnce();
    try { assert.equal(buildHistory.length, 3); } finally { await r.s.stop(); }

    // 5. Same-size edit with restored mtime (ctime changes) -> rebuilds
    const introPath = path.join(dir, 'docs', 'pages', 'guide', 'intro.md');
    const stBefore = statSync(introPath);
    writeFileSync(introPath, '---\ntitle: Start\n---\nWorld.\n', 'utf8');
    utimesSync(introPath, stBefore.atime, stBefore.mtime);
    r = await runOnce();
    try { assert.equal(buildHistory.length, 4); } finally { await r.s.stop(); }

    // 6. Theme file added -> rebuilds
    mkdirSync(path.join(dir, 'themes', 'custom'), { recursive: true });
    writeFileSync(path.join(dir, 'themes', 'custom', 'style.css'), '/* theme */\n', 'utf8');
    r = await runOnce();
    try { assert.equal(buildHistory.length, 5); } finally { await r.s.stop(); }

    // 7. Legacy manifest (no inputInventory) -> rebuilds
    const manifestPath = path.join(dir, '.gutendocs', 'build-manifest.json');
    const legacy = JSON.parse(readFileSync(manifestPath, 'utf8'));
    delete legacy.inputInventory;
    writeFileSync(manifestPath, JSON.stringify(legacy), 'utf8');
    r = await runOnce();
    try { assert.equal(buildHistory.length, 6); } finally { await r.s.stop(); }

    // 8. Mode switch to --include-drafts -> rebuilds with includeDrafts: true and emits draft warning
    r = await runOnce(['--include-drafts']);
    try {
      assert.equal(buildHistory.length, 7);
      assert.equal(buildHistory.at(-1).includeDrafts, true);
      assert.equal(r.s.isDraftPreview, true);
      assert.match(r.err, /Warning:.*draft|--include-drafts/i);
      assert.match(r.out, /includes drafts/i);
    } finally { await r.s.stop(); }

    // 9. Mode switch back to public preview -> rebuilds without drafts
    r = await runOnce();
    try {
      assert.equal(buildHistory.length, 8);
      assert.equal(buildHistory.at(-1).includeDrafts, false);
      assert.equal(r.s.isDraftPreview, false);
    } finally { await r.s.stop(); }

    // 10. Altered output file -> rebuilds
    writeFileSync(path.join(dir, 'dist', 'index.html'), '<h1>Tampered</h1>\n', 'utf8');
    r = await runOnce();
    try { assert.equal(buildHistory.length, 9); } finally { await r.s.stop(); }

    // 11. Build failure -> fails closed without starting preview server
    writeFileSync(path.join(dir, 'docs', 'pages', 'broken.md'), '---\ntitle: Broken\n---\n', 'utf8');
    let serverStarted = false;
    await assert.rejects(
      () =>
        runPreviewCommand({
          args: ['--host', '127.0.0.1', '--no-open'],
          cwd: dir,
          stdout: createBufferStream(),
          stderr: createBufferStream(),
          waitForSignal: false,
          buildHandler: async () => { throw new Error('Simulated build failure'); },
          startServer: async () => { serverStarted = true; },
          openUrl: () => {},
        }),
      /Simulated build failure/,
    );
    assert.equal(serverStarted, false, 'preview server must not start when lazy build fails');
  });
});

test('preview warns visibly on draft builds from build-manifest.json and stays quiet otherwise', async () => {
  const cases = [
    {
      name: 'top-level preview: true',
      outputRel: 'dist',
      manifest: { version: 1, output: 'dist', preview: true, files: [] },
      expectDraft: true,
    },
    {
      name: 'file-level preview: true',
      outputRel: 'dist',
      manifest: {
        version: 1,
        output: 'dist',
        preview: false,
        files: [{ path: 'draft/index.html', size: 10, sha256: 'a'.repeat(64), preview: true }],
      },
      expectDraft: true,
    },
    {
      name: 'production manifest preview: false',
      outputRel: 'dist',
      manifest: {
        version: 1,
        output: 'dist',
        preview: false,
        files: [{ path: 'index.html', size: 10, sha256: 'a'.repeat(64), preview: false }],
      },
      expectDraft: false,
    },
    {
      name: 'absent manifest',
      outputRel: 'dist',
      manifest: null,
      expectDraft: false,
    },
    {
      name: 'malformed JSON manifest',
      outputRel: 'dist',
      manifest: '{not-valid-json',
      expectDraft: false,
    },
    {
      name: 'mismatched manifest output path',
      outputRel: 'build/site',
      manifest: { version: 1, output: 'dist', preview: true, files: [] },
      expectDraft: false,
    },
  ];

  for (const tc of cases) {
    await withTempDir(async (dir) => {
      createBuiltProject(dir, {
        outputRel: tc.outputRel,
        files: { 'index.html': '<h1>Manifest Case</h1>\n' },
        manifest: tc.manifest,
      });
      const out = createBufferStream();
      const err = createBufferStream();
      const session = await runPreviewCommand({
        args: ['--host', '127.0.0.1', '--no-open'],
        cwd: dir,
        stdout: out,
        stderr: err,
        skipFreshnessCheck: true,
        waitForSignal: false,
        openUrl: () => {},
      });
      try {
        const res = await rawHttpRequest({ port: session.preview.port, path: '/' });
        assert.equal(res.statusCode, 200, tc.name);
        assert.equal(session.isDraftPreview, tc.expectDraft, tc.name);
        if (tc.expectDraft) {
          assert.match(err.toString(), /Warning:.*draft|--include-drafts/i, tc.name);
          assert.match(out.toString(), /includes drafts/i, tc.name);
        } else {
          assert.equal(err.toString(), '', tc.name);
          assert.doesNotMatch(out.toString(), /draft/i, tc.name);
        }
      } finally {
        await session.stop();
      }
    });
  }
});

test('preview binds 0.0.0.0 on a free port by default, prints Local and Network URLs, handles open vs --no-open, busy --port, and invalid flags', async () => {
  await withTempDir(async (dir) => {
    createBuiltProject(dir, { files: { 'index.html': '<h1>Network Test</h1>\n' } });

    // --help lists preview
    const helpOut = createBufferStream();
    assert.equal(await runCli(['--help'], { cwd: dir, stdout: helpOut, stderr: createBufferStream() }), 0);
    assert.match(helpOut.toString(), /\bpreview\b/);

    // parsePreviewArgs defaults
    assert.deepEqual(parsePreviewArgs([]), { host: '0.0.0.0', port: 0, openBrowser: true, includeDrafts: false, quiet: false });
    assert.deepEqual(parsePreviewArgs(['--include-drafts', '-q']), { host: '0.0.0.0', port: 0, openBrowser: true, includeDrafts: true, quiet: true });
    await stampFreshManifest(dir);

    // Default bind (0.0.0.0:0) with openUrl invoked
    const opened = [];
    const openOut = createBufferStream();
    const openSession = await runPreviewCommand({
      args: [],
      cwd: dir,
      stdout: openOut,
      stderr: createBufferStream(),
      waitForSignal: false,
      startServer: (opts) => {
        assert.equal(opts.host, '0.0.0.0');
        assert.equal(opts.port, 0);
        return startPreviewServer({ ...opts, networkHost: 'dev-1' });
      },
      openUrl: (url) => opened.push(url),
    });
    try {
      const addr = openSession.preview.server.address();
      assert.equal(addr.address, '0.0.0.0');
      assert.ok(addr.port > 0);
      assert.match(openOut.toString(), new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${addr.port}/`));
      assert.match(openOut.toString(), new RegExp(`Network:\\s+http://dev-1:${addr.port}/`));
      assert.deepEqual(opened, [`http://127.0.0.1:${addr.port}/`]);
    } finally {
      await openSession.stop();
    }

    // --no-open suppresses openUrl
    const noOpenCalls = [];
    const noOpenSession = await runPreviewCommand({
      args: ['--no-open'],
      cwd: dir,
      stdout: createBufferStream(),
      stderr: createBufferStream(),
      waitForSignal: false,
      startServer: (opts) => startPreviewServer({ ...opts, networkHost: 'dev-1' }),
      openUrl: (url) => noOpenCalls.push(url),
    });
    try {
      assert.deepEqual(noOpenCalls, []);
    } finally {
      await noOpenSession.stop();
    }

    // --host=127.0.0.1 omits Network URL
    const loopbackOut = createBufferStream();
    const loopbackSession = await runPreviewCommand({
      args: ['--host=127.0.0.1', '--no-open'],
      cwd: dir,
      stdout: loopbackOut,
      stderr: createBufferStream(),
      waitForSignal: false,
      openUrl: () => {},
    });
    try {
      assert.equal(loopbackSession.preview.server.address().address, '127.0.0.1');
      assert.match(loopbackOut.toString(), new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${loopbackSession.preview.port}/`));
      assert.doesNotMatch(loopbackOut.toString(), /^Network:/m);
    } finally {
      await loopbackSession.stop();
    }

    // Explicit busy --port fails cleanly with actionable error
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;
    try {
      const busyErr = createBufferStream();
      const busyCode = await runCli(
        ['preview', '--host', '127.0.0.1', '--port', String(busyPort), '--no-open'],
        { cwd: dir, stdout: createBufferStream(), stderr: busyErr },
      );
      assert.equal(busyCode, 1);
      assert.match(busyErr.toString(), /already in use/i);
      assert.match(busyErr.toString(), /--port/i);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }

    // Invalid CLI flags
    for (const badArgs of [
      ['preview', '--unknown'],
      ['preview', '--port', '0'],
      ['preview', '--port', '65536'],
      ['preview', '--port', 'abc'],
      ['preview', '--host'],
      ['preview', '--host='],
    ]) {
      const badErr = createBufferStream();
      const badCode = await runCli(badArgs, { cwd: dir, stdout: createBufferStream(), stderr: badErr });
      assert.equal(badCode, 1, `Expected exit 1 for ${badArgs.join(' ')}`);
      assert.match(badErr.toString(), /Error \[cli\]/, `Expected CLI error for ${badArgs.join(' ')}`);
      assert.match(badErr.toString(), /Fix:/, `Expected usage hint for ${badArgs.join(' ')}`);
    }
  });
});

test('preview honors siteUrl subpath prefix, strict segment boundary, and GD-14 getSiteUrlBasePath contract', async () => {
  // Unit checks for normalizeSitePrefix and resolveSiteBasePath
  assert.equal(resolveSiteBasePath({ siteUrl: 'https://ignored.example/x/' }, { getSiteUrlBasePath: () => '/manual/' }), '/manual/');
  assert.equal(resolveSiteBasePath({ siteUrl: 'https://ignored.example/x/' }, { getSiteUrlBasePath: () => '/' }), '/');
  assert.equal(resolveSiteBasePath({ siteUrl: 'https://example.org/manual' }, {}), '/manual/');
  assert.equal(resolveSiteBasePath({ siteUrl: 'https://example.org/docs/v2/' }, {}), '/docs/v2/');
  assert.equal(resolveSiteBasePath({ siteUrl: 'https://example.org' }, {}), '/');
  assert.equal(resolveSiteBasePath({ siteUrl: null }, {}), '/');
  assert.throws(() => normalizeSitePrefix('ftp://example.org/docs'), /http:|https:/i);
  assert.throws(() => normalizeSitePrefix('/../bad/'), /Invalid siteUrl|Unsafe path/i);
  assert.throws(() => normalizeSitePrefix('/bad\\path/'), /Invalid siteUrl/i);
  assert.throws(() => normalizeSitePrefix('/%ZZ/'), /percent-encoding/i);

  // Live subpath server via runPreviewCommand
  await withTempDir(async (dir) => {
    createBuiltProject(dir, {
      files: {
        'index.html': '<h1>Manual Home</h1>\n',
        '404.html': '<h1>Manual 404</h1>\n',
        'guide/install/index.html': '<h1>Manual Install</h1>\n',
        'assets/app.js': 'console.log("ok");\n',
      },
    });
    const baseCfg = loadConfig(dir);
    const out = createBufferStream();
    const opened = [];
    const session = await runPreviewCommand({
      args: [],
      cwd: dir,
      stdout: out,
      stderr: createBufferStream(),
      loadProjectConfig: () => ({ ...baseCfg, siteUrl: 'https://example.org/manual/' }),
      startServer: (opts) => startPreviewServer({ ...opts, networkHost: 'dev-1' }),
      openUrl: (url) => opened.push(url),
      skipFreshnessCheck: true,
      waitForSignal: false,
    });
    try {
      const { port } = session.preview;
      assert.match(out.toString(), new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${port}/manual/`));
      assert.match(out.toString(), new RegExp(`Network:\\s+http://dev-1:${port}/manual/`));
      assert.deepEqual(opened, [`http://127.0.0.1:${port}/manual/`]);

      const home = await rawHttpRequest({ port, path: '/manual/' });
      assert.equal(home.statusCode, 200);
      assert.equal(home.text, '<h1>Manual Home</h1>\n');

      const barePrefix = await rawHttpRequest({ port, path: '/manual' });
      assert.equal(barePrefix.statusCode, 301);
      assert.equal(barePrefix.headers.location, '/manual/');

      const barePrefixQuery = await rawHttpRequest({ port, path: '/manual?tab=cli' });
      assert.equal(barePrefixQuery.statusCode, 301);
      assert.equal(barePrefixQuery.headers.location, '/manual/?tab=cli');

      const install = await rawHttpRequest({ port, path: '/manual/guide/install/' });
      assert.equal(install.statusCode, 200);
      assert.equal(install.text, '<h1>Manual Install</h1>\n');

      const installNoSlash = await rawHttpRequest({ port, path: '/manual/guide/install' });
      assert.equal(installNoSlash.statusCode, 301);
      assert.equal(installNoSlash.headers.location, '/manual/guide/install/');

      const asset = await rawHttpRequest({ port, path: '/manual/assets/app.js' });
      assert.equal(asset.statusCode, 200);
      assert.equal(asset.text, 'console.log("ok");\n');

      // Strict segment boundary + out-of-prefix + in-prefix missing routes all return real 404
      for (const missingPath of [
        '/manual-other/',
        '/manual-other',
        '/',
        '/guide/install/',
        '/assets/app.js',
        '/manual/nope/',
      ]) {
        const res = await rawHttpRequest({ port, path: missingPath });
        assert.equal(res.statusCode, 404, `Expected 404 for ${missingPath}`);
        assert.equal(res.text, '<h1>Manual 404</h1>\n', `Expected 404.html for ${missingPath}`);
      }
    } finally {
      await session.stop();
    }
  });
});

test('preview serves GET/HEAD with accurate MIME types, 405, directory indexes, verbatim redirect stubs, and real 404 responses', async () => {
  const redirectStub =
    '<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex">' +
    '<meta http-equiv="refresh" content="0; url=../guide/install/">' +
    '<link rel="canonical" href="../guide/install/"></head>' +
    '<body><a href="../guide/install/">Moved to Install</a></body></html>\n';
  const custom404Html = '<!doctype html><html><body><h1>Custom 404</h1></body></html>\n';

  const mimeCases = [
    ['page.html', '<h1>Hi</h1>\n', 'text/html; charset=utf-8'],
    ['assets/style.css', 'body{color:#000}\n', 'text/css; charset=utf-8'],
    ['assets/app.js', 'export const ok = 1;\n', 'text/javascript; charset=utf-8'],
    ['assets/data.json', '{"ok":true}\n', 'application/json; charset=utf-8'],
    ['assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml'],
    ['assets/pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'],
    ['assets/pic.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
    ['assets/pic.webp', Buffer.from('RIFFWEB'), 'image/webp'],
    ['assets/pic.avif', Buffer.from('ftypavif'), 'image/avif'],
    ['assets/anim.gif', Buffer.from('GIF89a'), 'image/gif'],
    ['assets/favicon.ico', Buffer.from([0, 0, 1, 0]), 'image/x-icon'],
    ['assets/font.woff2', Buffer.from('wOF2'), 'font/woff2'],
    ['assets/search.wasm', Buffer.from([0x00, 0x61, 0x73, 0x6d]), 'application/wasm'],
    ['sitemap.xml', '<urlset/>', 'application/xml; charset=utf-8'],
    ['robots.txt', 'User-agent: *\nAllow: /\n', 'text/plain; charset=utf-8'],
    ['pagefind/pagefind.pf_meta', Buffer.from([1, 2, 3]), 'application/octet-stream'],
    ['pagefind/index.pf_index', Buffer.from([4, 5, 6]), 'application/octet-stream'],
    ['pagefind/chunk.pf_fragment', Buffer.from([7, 8, 9]), 'application/octet-stream'],
    ['pagefind/main.pagefind', Buffer.from([10, 11]), 'application/octet-stream'],
  ];

  await withTempDir(async (dir) => {
    const files = {
      'index.html': '<h1>Home Page</h1>\n',
      '404.html': custom404Html,
      'guide/install/index.html': '<h1>Install</h1>\n',
      'old-guide/index.html': redirectStub,
    };
    for (const [rel, body] of mimeCases) {
      files[rel] = body;
    }

    const { outputDir } = createBuiltProject(dir, { files });
    const preview = await startPreviewServer({ outputDir, host: '127.0.0.1', port: 0 });
    try {
      const { port } = preview;

      for (const [rel, body, expectedMime] of mimeCases) {
        const expectedBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const getRes = await rawHttpRequest({ port, method: 'GET', path: `/${rel}` });
        assert.equal(getRes.statusCode, 200, `GET /${rel}`);
        assert.equal(getRes.headers['content-type'], expectedMime, `Content-Type /${rel}`);
        assert.equal(Number(getRes.headers['content-length']), expectedBuf.length, `Content-Length /${rel}`);
        assert.equal(getRes.headers['cache-control'], 'no-store', `Cache-Control /${rel}`);
        assert.equal(getRes.headers['x-content-type-options'], 'nosniff', `nosniff /${rel}`);
        assert.deepEqual(getRes.body, expectedBuf, `Body /${rel}`);

        const headRes = await rawHttpRequest({ port, method: 'HEAD', path: `/${rel}` });
        assert.equal(headRes.statusCode, 200, `HEAD /${rel}`);
        assert.equal(headRes.headers['content-type'], expectedMime, `HEAD Content-Type /${rel}`);
        assert.equal(Number(headRes.headers['content-length']), expectedBuf.length, `HEAD Content-Length /${rel}`);
        assert.equal(headRes.body.length, 0, `HEAD body must be empty for /${rel}`);
      }

      // HEAD on missing route -> 404 with matching headers and 0-byte body
      const head404 = await rawHttpRequest({ port, method: 'HEAD', path: '/missing/' });
      assert.equal(head404.statusCode, 404);
      assert.equal(head404.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(Number(head404.headers['content-length']), Buffer.byteLength(custom404Html));
      assert.equal(head404.body.length, 0);

      // Unsupported HTTP methods -> 405 with Allow: GET, HEAD
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        for (const reqPath of ['/', '/guide/install/']) {
          const res = await rawHttpRequest({ port, method, path: reqPath });
          assert.equal(res.statusCode, 405, `${method} ${reqPath}`);
          assert.equal(res.headers.allow, 'GET, HEAD', `Allow header for ${method} ${reqPath}`);
        }
      }

      // Directory index & trailing slash redirect
      const root = await rawHttpRequest({ port, path: '/' });
      assert.equal(root.statusCode, 200);
      assert.equal(root.text, '<h1>Home Page</h1>\n');

      const install = await rawHttpRequest({ port, path: '/guide/install/' });
      assert.equal(install.statusCode, 200);
      assert.equal(install.text, '<h1>Install</h1>\n');

      const installNoSlash = await rawHttpRequest({ port, path: '/guide/install' });
      assert.equal(installNoSlash.statusCode, 301);
      assert.equal(installNoSlash.headers.location, '/guide/install/');

      const installQuery = await rawHttpRequest({ port, path: '/guide/install?ref=1' });
      assert.equal(installQuery.statusCode, 301);
      assert.equal(installQuery.headers.location, '/guide/install/?ref=1');

      // Redirect stub served verbatim
      const stubRes = await rawHttpRequest({ port, path: '/old-guide/' });
      assert.equal(stubRes.statusCode, 200);
      assert.equal(stubRes.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(stubRes.text, redirectStub);

      const stubNoSlash = await rawHttpRequest({ port, path: '/old-guide' });
      assert.equal(stubNoSlash.statusCode, 301);
      assert.equal(stubNoSlash.headers.location, '/old-guide/');

      // Real 404 with 404.html (never serves index.html)
      for (const missingPath of ['/missing', '/guide/missing/', '/assets/missing.js']) {
        const res = await rawHttpRequest({ port, path: missingPath });
        assert.equal(res.statusCode, 404, missingPath);
        assert.equal(res.text, custom404Html, missingPath);
        assert.doesNotMatch(res.text, /Home Page/);
      }
    } finally {
      await preview.stop();
    }
  });

  // Fallback plain-text 404 when 404.html is absent
  await withTempDir(async (dir) => {
    const { outputDir } = createBuiltProject(dir, {
      files: { 'index.html': '<h1>Home Page</h1>\n' },
    });
    const preview = await startPreviewServer({ outputDir, host: '127.0.0.1', port: 0 });
    try {
      const getMissing = await rawHttpRequest({ port: preview.port, path: '/missing' });
      assert.equal(getMissing.statusCode, 404);
      assert.equal(getMissing.headers['content-type'], 'text/plain; charset=utf-8');
      assert.equal(getMissing.text, '404 Not Found\n');

      const headMissing = await rawHttpRequest({ port: preview.port, method: 'HEAD', path: '/missing' });
      assert.equal(headMissing.statusCode, 404);
      assert.equal(headMissing.headers['content-type'], 'text/plain; charset=utf-8');
      assert.equal(Number(headMissing.headers['content-length']), Buffer.byteLength('404 Not Found\n'));
      assert.equal(headMissing.body.length, 0);
    } finally {
      await preview.stop();
    }
  });
});

test('preview blocks traversal, backslashes, encoded separators, null bytes, malformed escapes, symlink escapes, dotfiles, and directory listings', async () => {
  await withTempDir(async (dir) => {
    const outsideSecret = 'TOP_SECRET_OUTSIDE_VALUE';
    const dotfileSecret = 'DOTENV_SECRET_VALUE';
    const outsideDir = path.join(dir, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(dir, 'outside-secret.txt'), outsideSecret, 'utf8');
    writeFileSync(path.join(outsideDir, 'secret.txt'), outsideSecret, 'utf8');

    const { outputDir } = createBuiltProject(dir, {
      files: {
        'index.html': '<h1>Safe Home</h1>\n',
        'guide/install/index.html': '<h1>Install</h1>\n',
        'assets/app.js': 'console.log("hi");\n',
        '.env': dotfileSecret,
        '.htaccess': 'RewriteEngine On\n',
        '.hidden/secret.txt': dotfileSecret,
        '.gutendocs/build-manifest.json': '{"secret":true}\n',
      },
    });
    symlinkSync(path.join(dir, 'outside-secret.txt'), path.join(outputDir, 'leak.txt'));
    symlinkSync(outsideDir, path.join(outputDir, 'escaped-dir'));
    symlinkSync(path.join(outputDir, '.env'), path.join(outputDir, 'link-to-env.txt'));

    const preview = await startPreviewServer({ outputDir, host: '127.0.0.1', port: 0 });
    try {
      const { port } = preview;

      const badRequestLines = [
        'GET /../gutendocs.json HTTP/1.1',
        'GET /guide/../../gutendocs.json HTTP/1.1',
        'GET /../outside-secret.txt HTTP/1.1',
        'GET /./index.html HTTP/1.1',
        'GET /..\\gutendocs.json HTTP/1.1',
        'GET /guide\\install/ HTTP/1.1',
        'GET /assets\\app.js HTTP/1.1',
        'GET /guide%2finstall/ HTTP/1.1',
        'GET /guide%2Finstall/ HTTP/1.1',
        'GET /guide%5cinstall/ HTTP/1.1',
        'GET /..%2f..%2fgutendocs.json HTTP/1.1',
        'GET /..%5c..%5cgutendocs.json HTTP/1.1',
        'GET /%2e%2e/gutendocs.json HTTP/1.1',
        'GET /%2eenv HTTP/1.1',
        'GET //evil.com/index.html HTTP/1.1',
        'GET /guide//install/ HTTP/1.1',
        'GET /index.html%00.png HTTP/1.1',
        'GET /%00 HTTP/1.1',
        'GET /index.html\x01 HTTP/1.1',
        'GET /%ZZ HTTP/1.1',
        'GET /%E0%A4%A HTTP/1.1',
        'GET /%2 HTTP/1.1',
      ];
      for (const requestLine of badRequestLines) {
        const res = await rawTcpHttpRequest({ port, requestLine });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(requestLine)}`);
        assert.ok(!res.bodyText.includes(outsideSecret), `Secret leaked for ${requestLine}`);
        assert.ok(!res.bodyText.includes(dotfileSecret), `Dotfile leaked for ${requestLine}`);
        assert.ok(!res.bodyText.includes('Preview Test Site'), `Config leaked for ${requestLine}`);
      }

      const notFoundPaths = [
        '/leak.txt',
        '/escaped-dir/secret.txt',
        '/escaped-dir/',
        '/.env',
        '/.htaccess',
        '/.hidden/secret.txt',
        '/.gutendocs/build-manifest.json',
        '/link-to-env.txt',
        '/assets/',
        '/assets',
      ];
      for (const reqPath of notFoundPaths) {
        const res = await rawHttpRequest({ port, path: reqPath });
        assert.equal(res.statusCode, 404, `Expected 404 for ${reqPath}`);
        assert.ok(!res.text.includes(outsideSecret), `Secret leaked for ${reqPath}`);
        assert.ok(!res.text.includes(dotfileSecret), `Dotfile leaked for ${reqPath}`);
        assert.ok(!res.text.includes('RewriteEngine'), `.htaccess leaked for ${reqPath}`);
        assert.ok(!res.text.includes('app.js'), `Directory listing leaked for ${reqPath}`);
      }
    } finally {
      await preview.stop();
    }
  });

  // Symlinked 404.html must fall back to plain text instead of leaking outside target
  await withTempDir(async (dir) => {
    const outsideSecret = 'SYMLINK_404_SECRET';
    writeFileSync(path.join(dir, 'outside-secret.txt'), outsideSecret, 'utf8');
    const { outputDir } = createBuiltProject(dir, {
      files: { 'index.html': '<h1>Safe Home</h1>\n' },
    });
    symlinkSync(path.join(dir, 'outside-secret.txt'), path.join(outputDir, '404.html'));

    const preview = await startPreviewServer({ outputDir, host: '127.0.0.1', port: 0 });
    try {
      const res = await rawHttpRequest({ port: preview.port, path: '/missing' });
      assert.equal(res.statusCode, 404);
      assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
      assert.equal(res.text, '404 Not Found\n');
      assert.ok(!res.text.includes(outsideSecret));
    } finally {
      await preview.stop();
    }
  });
});

test('preview CLI shuts down cleanly on SIGINT and SIGTERM even with open keep-alive connections', async () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    await withTempDir(async (dir) => {
      createBuiltProject(dir, { files: { 'index.html': '<h1>Shutdown Check</h1>\n' } });
      await stampFreshManifest(dir);

      const child = spawn(
        process.execPath,
        [CLI_ENTRY, 'preview', '--host', '127.0.0.1', '--no-open'],
        { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });

      const exitPromise = new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });

      const agent = new http.Agent({ keepAlive: true });
      try {
        const port = await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for preview startup (${sig}). stdout=${stdout} stderr=${stderr}`)),
            5000,
          );
          const checkOutput = () => {
            const match = /Local:\s+http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
            if (match) {
              clearTimeout(timer);
              resolve(Number(match[1]));
            }
          };
          child.stdout.on('data', checkOutput);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            reject(new Error(`Preview exited early (${sig}) code=${code} signal=${signal} stderr=${stderr}`));
          });
        });

        // Keep an HTTP keep-alive socket open while signaling shutdown
        const body = await new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, path: '/', method: 'GET', agent, headers: { Connection: 'keep-alive' } },
            (res) => {
              assert.equal(res.statusCode, 200);
              const chunks = [];
              res.on('data', (chunk) => chunks.push(chunk));
              res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(body, '<h1>Shutdown Check</h1>\n');

        child.kill(sig);

        const result = await Promise.race([
          exitPromise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Timed out waiting for clean ${sig} shutdown`)), 5000),
          ),
        ]);
        assert.equal(result.code, 0, `${sig} exit code`);
        assert.equal(result.signal, null, `${sig} exit signal`);
        assert.equal(stderr, '', `${sig} stderr`);

        await assertConnectionRefused('127.0.0.1', port);
      } finally {
        agent.destroy();
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exitPromise;
        }
      }
    });
  }
});

test('preview integrates end-to-end with real GD-14 loadConfig and getSiteUrlBasePath subpath normalization', async () => {
  for (const [rawSiteUrl, expectedBasePath, expectedBarePath] of [
    ['https://example.org/manual/', '/manual/', '/manual'],
    ['https://example.org/docs/v1', '/docs/v1/', '/docs/v1'],
  ]) {
    await withTempDir(async (dir) => {
      createBuiltProject(dir, {
        configExtra: {
          title: 'GD14 Preview Subpath',
          siteUrl: rawSiteUrl,
        },
        files: {
          'index.html': '<h1>GD14 Home</h1>\n',
          '404.html': '<h1>GD14 Custom 404</h1>\n',
          'guide/index.html': '<h1>GD14 Guide</h1>\n',
        },
      });

      const loaded = loadConfig(dir);
      await stampFreshManifest(dir);
      assert.equal(getSiteUrlBasePath(loaded), expectedBasePath);
      assert.equal(resolveSiteBasePath(loaded), expectedBasePath);

      const out = createBufferStream();
      const err = createBufferStream();
      const session = await runPreviewCommand({
        args: ['--host', '127.0.0.1', '--no-open'],
        cwd: dir,
        stdout: out,
        stderr: err,
        waitForSignal: false,
      });
      try {
        const { port } = session.preview;
        assert.equal(err.toString(), '');
        assert.equal(session.preview.sitePrefix, expectedBasePath);
        assert.match(out.toString(), new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${port}${expectedBasePath}`));

        const resBare = await rawHttpRequest({ port, path: expectedBarePath });
        assert.equal(resBare.statusCode, 301);
        assert.equal(resBare.headers.location, expectedBasePath);

        const resRoot = await rawHttpRequest({ port, path: expectedBasePath });
        assert.equal(resRoot.statusCode, 200);
        assert.equal(resRoot.text, '<h1>GD14 Home</h1>\n');

        const resGuide = await rawHttpRequest({ port, path: `${expectedBasePath}guide/` });
        assert.equal(resGuide.statusCode, 200);
        assert.equal(resGuide.text, '<h1>GD14 Guide</h1>\n');

        const resOutsideRoot = await rawHttpRequest({ port, path: '/' });
        assert.equal(resOutsideRoot.statusCode, 404);
        assert.equal(resOutsideRoot.headers['content-type'], 'text/html; charset=utf-8');
        assert.equal(resOutsideRoot.text, '<h1>GD14 Custom 404</h1>\n');

        const resOutsideSibling = await rawHttpRequest({ port, path: `${expectedBarePath}-other/` });
        assert.equal(resOutsideSibling.statusCode, 404);
        assert.equal(resOutsideSibling.text, '<h1>GD14 Custom 404</h1>\n');
      } finally {
        await session.stop();
      }
    });
  }
});
