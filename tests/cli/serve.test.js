import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseServeArgs, runServeCommand } from '../../src/cli/commands/serve.js';
import { runCli } from '../../src/cli/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');

function createBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    toString() {
      return text;
    },
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-serve-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, ...relPath.split('/'));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/**
 * Send a raw HTTP request without URL path normalization (unlike WHATWG fetch)
 * so server-side path traversal and percent-encoding checks are actually exercised.
 */
function rawHttpRequest({ host = '127.0.0.1', port, method = 'GET', requestPath = '/' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body,
          text: body.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function reserveFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port: 0 }, () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function occupyPort(host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host, port }, () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function spawnServeSubprocess(args, cwd, { env = {} } = {}) {
  const child = spawn(process.execPath, [CLI_ENTRY, 'serve', ...args], {
    cwd,
    env: { ...process.env, LANG: 'en_US.UTF-8', CI: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const waitForReady = (timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for gutendocs serve output.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      timer.unref?.();

      const check = () => {
        const match = /^Local:\s+(http:\/\/[^\s]+)$/m.exec(stdout);
        if (match) {
          clearTimeout(timer);
          child.stdout.off('data', check);
          child.off('exit', onExit);
          resolve({ localUrl: match[1], stdout, stderr });
        }
      };
      const onExit = (code, signal) => {
        clearTimeout(timer);
        child.stdout.off('data', check);
        reject(new Error(`gutendocs serve exited early (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      };
      child.stdout.on('data', check);
      child.once('exit', onExit);
      check();
    });

  const waitForExit = (timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return resolve({ code: child.exitCode, signal: child.signalCode, stdout, stderr });
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Timed out waiting for gutendocs serve to exit.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      timer.unref?.();
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });

  return { child, waitForReady, waitForExit };
}

test('CLI argument parsing accepts space/= forms with default port 8000 and rejects invalid, missing, repeated, and unknown options', async () => {
  const defaults = parseServeArgs([]);
  assert.equal(defaults.output, undefined);
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 8000);
  assert.equal(defaults.openBrowser, true);

  const spaced = parseServeArgs(['--output', 'out/site', '--host', '0.0.0.0', '--port', '4123', '--no-open']);
  assert.equal(spaced.output, 'out/site');
  assert.equal(spaced.host, '0.0.0.0');
  assert.equal(spaced.port, 4123);
  assert.equal(spaced.openBrowser, false);

  const eqForm = parseServeArgs(['--output=build/docs', '--host=[::1]', '--port=65535']);
  assert.equal(eqForm.output, 'build/docs');
  assert.equal(eqForm.host, '::1');
  assert.equal(eqForm.port, 65535);
  assert.equal(eqForm.openBrowser, true);

  await withTempDir(async (dir) => {
    const invalidCases = [
      ['serve', 'positional'],
      ['serve', '--unknown'],
      ['serve', '--output'],
      ['serve', '--output', '--no-open'],
      ['serve', '--output='],
      ['serve', '--output', '   '],
      ['serve', '--output', 'a\nb'],
      ['serve', '--output', 'a', '--output', 'b'],
      ['serve', '--output=a', '--output=b'],
      ['serve', '--host'],
      ['serve', '--host', '--no-open'],
      ['serve', '--host='],
      ['serve', '--host', 'http://127.0.0.1'],
      ['serve', '--host=127.0.0.1:8000'],
      ['serve', '--host=127.0.0.1/path'],
      ['serve', '--host', 'my host'],
      ['serve', '--port'],
      ['serve', '--port='],
      ['serve', '--port', 'abc'],
      ['serve', '--port', '80.5'],
      ['serve', '--port', '-1'],
      ['serve', '--port', '0'],
      ['serve', '--port=65536'],
    ];

    for (const argv of invalidCases) {
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const code = await runCli(argv, { cwd: dir, stdout, stderr, serveDeps: { waitForSignal: false } });
      assert.equal(code, 1, `Expected exit 1 for ${JSON.stringify(argv)}`);
      assert.equal(stdout.toString(), '');
      assert.match(stderr.toString(), /Error \[cli\]/, `Expected CLI error for ${JSON.stringify(argv)}`);
      assert.match(stderr.toString(), /Fix:/, `Expected actionable hint for ${JSON.stringify(argv)}`);
    }
    assert.deepEqual(readdirSync(dir), [], 'Invalid serve CLI invocations must create zero files');
  });
});

test('output folder precedence (--output > paths.output > dist/), outside-project support, and missing/non-dir/empty errors via CLI', async () => {
  await withTempDir(async (root) => {
    // 1. Outside any Gutendocs project (no gutendocs.json, no docs/): default dist/ and --output both work
    const outsideDir = path.join(root, 'outside');
    writeFile(outsideDir, 'dist/index.html', '<h1>Outside Dist</h1>');
    writeFile(outsideDir, 'custom-export/index.html', '<h1>Outside Custom</h1>');

    for (const [args, expectedBody] of [
      [['--no-open'], '<h1>Outside Dist</h1>'],
      [['--no-open', '--output', 'custom-export'], '<h1>Outside Custom</h1>'],
    ]) {
      const port = await reserveFreePort();
      const handle = await runServeCommand({
        args: [...args, '--port', String(port)],
        cwd: outsideDir,
        stdout: createBufferStream(),
        waitForSignal: false,
      });
      try {
        const res = await rawHttpRequest({ port: handle.port, requestPath: '/' });
        assert.equal(res.status, 200);
        assert.equal(res.text, expectedBody);
      } finally {
        await handle.stop();
      }
    }

    // 2. Project with gutendocs.json but no paths.output defaults to dist/
    const defaultCfgProject = path.join(root, 'default-cfg-project');
    writeFile(defaultCfgProject, 'gutendocs.json', JSON.stringify({ version: 1, siteTitle: 'Default Dist' }));
    writeFile(defaultCfgProject, 'dist/index.html', '<h1>Project Default Dist</h1>');
    {
      const port = await reserveFreePort();
      const handle = await runServeCommand({
        args: ['--no-open', '--port', String(port)],
        cwd: defaultCfgProject,
        stdout: createBufferStream(),
        waitForSignal: false,
      });
      try {
        const res = await rawHttpRequest({ port: handle.port, requestPath: '/' });
        assert.equal(res.status, 200);
        assert.equal(res.text, '<h1>Project Default Dist</h1>');
      } finally {
        await handle.stop();
      }
    }

    // 3. Project with paths.output in gutendocs.json serves paths.output by default via real CLI,
    //    and --output (space and =) overrides it without changing gutendocs.json
    const projectDir = path.join(root, 'project');
    const configPath = writeFile(
      projectDir,
      'gutendocs.json',
      `${JSON.stringify({ version: 1, siteTitle: 'Serve Precedence', paths: { output: 'build/site' } }, null, 2)}\n`,
    );
    const configBefore = readFileSync(configPath, 'utf8');
    writeFile(projectDir, 'dist/index.html', '<h1>Ignored Default Dist</h1>');
    writeFile(projectDir, 'build/site/index.html', '<h1>Configured Paths Output</h1>');
    writeFile(root, 'external-build/index.html', '<h1>CLI Override</h1>');

    const cfgPort = await reserveFreePort();
    const cfgProc = spawnServeSubprocess(['--no-open', '--port', String(cfgPort)], projectDir);
    try {
      const ready = await cfgProc.waitForReady();
      assert.equal(ready.localUrl, `http://127.0.0.1:${cfgPort}/`);
      const res = await rawHttpRequest({ port: cfgPort, requestPath: '/' });
      assert.equal(res.status, 200);
      assert.equal(res.text, '<h1>Configured Paths Output</h1>');
      cfgProc.child.kill('SIGTERM');
      assert.equal((await cfgProc.waitForExit()).code, 0);
    } finally {
      if (cfgProc.child.exitCode === null && cfgProc.child.signalCode === null) {
        try { cfgProc.child.kill('SIGKILL'); } catch {}
      }
    }

    for (const args of [
      ['--no-open', '--output', '../external-build'],
      ['--no-open', '--output=../external-build'],
    ]) {
      const port = await reserveFreePort();
      const handle = await runServeCommand({
        args: [...args, '--port', String(port)],
        cwd: projectDir,
        stdout: createBufferStream(),
        waitForSignal: false,
      });
      try {
        const res = await rawHttpRequest({ port: handle.port, requestPath: '/' });
        assert.equal(res.status, 200);
        assert.equal(res.text, '<h1>CLI Override</h1>');
      } finally {
        await handle.stop();
      }
    }
    assert.equal(readFileSync(configPath, 'utf8'), configBefore, '--output must never modify gutendocs.json');

    // --output bypasses gutendocs.json even when gutendocs.json in cwd is invalid
    const brokenCfgDir = path.join(root, 'broken-cfg');
    writeFile(brokenCfgDir, 'gutendocs.json', '{ invalid json');
    const bypassPort = await reserveFreePort();
    const bypassHandle = await runServeCommand({
      args: ['--no-open', '--output', '../external-build', '--port', String(bypassPort)],
      cwd: brokenCfgDir,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    try {
      const res = await rawHttpRequest({ port: bypassHandle.port, requestPath: '/' });
      assert.equal(res.status, 200);
      assert.equal(res.text, '<h1>CLI Override</h1>');
    } finally {
      await bypassHandle.stop();
    }

    // 4. Missing folder, regular file path, and empty directory all fail with exit 1 and gutendocs build hint
    const errorRoot = path.join(root, 'errors');
    mkdirSync(path.join(errorRoot, 'empty-dir'), { recursive: true });
    writeFile(errorRoot, 'not-a-dir', 'plain file');

    for (const args of [
      ['serve', '--no-open'],
      ['serve', '--no-open', '--output', 'missing-folder'],
      ['serve', '--no-open', '--output', 'not-a-dir'],
      ['serve', '--no-open', '--output', 'empty-dir'],
    ]) {
      const stderr = createBufferStream();
      const code = await runCli(args, {
        cwd: errorRoot,
        stdout: createBufferStream(),
        stderr,
        serveDeps: { waitForSignal: false },
      });
      assert.equal(code, 1, `Expected exit 1 for ${JSON.stringify(args)}`);
      assert.match(stderr.toString(), /Error \[serve\]/);
      assert.match(stderr.toString(), /gutendocs build/);
    }
  });
});

test('HTTP static serving handles GET/HEAD/405, index.html, trailing-slash 301 (incl. UTF-8), 404.html + fallback, MIME types, streaming, and no directory listings', async () => {
  await withTempDir(async (root) => {
    const siteDir = path.join(root, 'dist');
    const largePayload = Buffer.alloc(96 * 1024, 0x41);
    writeFile(siteDir, 'index.html', '<!doctype html><title>Home</title><h1>Home</h1>');
    writeFile(siteDir, 'guide/index.html', '<!doctype html><h1>Guide</h1>');
    writeFile(siteDir, 'über guide/index.html', '<!doctype html><h1>UTF8 Folder</h1>');
    writeFile(siteDir, '404.html', '<!doctype html><h1>Custom Missing Page</h1>');
    writeFile(siteDir, 'assets/app.css', 'body { color: #111; }');
    writeFile(siteDir, 'assets/app.js', 'console.log("ok");');
    writeFile(siteDir, 'assets/data.json', '{"ok":true}');
    writeFile(siteDir, 'assets/feed.xml', '<rss/>');
    writeFile(siteDir, 'assets/blog.rss', '<rss/>');
    writeFile(siteDir, 'assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFile(siteDir, 'assets/pixel.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFile(siteDir, 'assets/pic.webp', Buffer.from('RIFF'));
    writeFile(siteDir, 'assets/font.woff2', Buffer.from('wOF2'));
    writeFile(siteDir, 'pagefind/pagefind.wasm', Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    writeFile(siteDir, 'pagefind/index.pf_meta', Buffer.from([0x01, 0x02, 0x03]));
    writeFile(siteDir, 'downloads/spec.pdf', Buffer.from('%PDF-1.4\n'));
    writeFile(siteDir, 'robots.txt', 'User-agent: *\n');
    writeFile(siteDir, 'assets/hello world.txt', 'spaced content');
    writeFile(siteDir, 'assets/large.bin', largePayload);
    writeFile(siteDir, 'assets/empty.txt', '');
    writeFile(siteDir, 'no-index-dir/secret-listing.txt', 'do not list directory');

    const port = await reserveFreePort();
    const handle = await runServeCommand({
      args: ['--no-open', '--port', String(port)],
      cwd: root,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    try {
      // Root and nested index.html + HEAD parity
      const home = await rawHttpRequest({ port, requestPath: '/' });
      assert.equal(home.status, 200);
      assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(home.headers['x-content-type-options'], 'nosniff');
      assert.equal(home.headers['content-length'], String(Buffer.byteLength(home.body)));
      assert.match(home.text, /<h1>Home<\/h1>/);

      const headHome = await rawHttpRequest({ port, method: 'HEAD', requestPath: '/' });
      assert.equal(headHome.status, 200);
      assert.equal(headHome.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(headHome.headers['content-length'], home.headers['content-length']);
      assert.equal(headHome.body.length, 0);

      const guide = await rawHttpRequest({ port, requestPath: '/guide/' });
      assert.equal(guide.status, 200);
      assert.match(guide.text, /<h1>Guide<\/h1>/);

      // Trailing-slash 301 redirect preserves query string, encodes UTF-8/spaces safely, and avoids open redirect
      const redir = await rawHttpRequest({ port, requestPath: '/guide?tab=cli' });
      assert.equal(redir.status, 301);
      assert.equal(redir.headers.location, '/guide/?tab=cli');

      const utf8Redir = await rawHttpRequest({ port, requestPath: '/%C3%BCber%20guide' });
      assert.equal(utf8Redir.status, 301);
      assert.equal(utf8Redir.headers.location, '/%C3%BCber%20guide/');
      const utf8Page = await rawHttpRequest({ port, requestPath: utf8Redir.headers.location });
      assert.equal(utf8Page.status, 200);
      assert.match(utf8Page.text, /<h1>UTF8 Folder<\/h1>/);

      const doubleSlashRedir = await rawHttpRequest({ port, requestPath: '//guide' });
      assert.equal(doubleSlashRedir.status, 301);
      assert.equal(doubleSlashRedir.headers.location, '/guide/');

      // Directory without index.html must never expose a directory listing; regular file with trailing slash returns 404
      const noIndex = await rawHttpRequest({ port, requestPath: '/no-index-dir/' });
      assert.equal(noIndex.status, 404);
      assert.doesNotMatch(noIndex.text, /secret-listing\.txt/);
      assert.match(noIndex.text, /Custom Missing Page/);

      const fileWithSlash = await rawHttpRequest({ port, requestPath: '/robots.txt/' });
      assert.equal(fileWithSlash.status, 404);

      // Custom 404.html served with 404 status for GET and empty body for HEAD
      const notFound = await rawHttpRequest({ port, requestPath: '/does-not-exist' });
      assert.equal(notFound.status, 404);
      assert.equal(notFound.headers['content-type'], 'text/html; charset=utf-8');
      assert.match(notFound.text, /Custom Missing Page/);

      const headNotFound = await rawHttpRequest({ port, method: 'HEAD', requestPath: '/does-not-exist' });
      assert.equal(headNotFound.status, 404);
      assert.equal(headNotFound.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(headNotFound.body.length, 0);

      // Read-only: non-GET/HEAD methods return 405 with Allow header
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        const res = await rawHttpRequest({ port, method, requestPath: '/' });
        assert.equal(res.status, 405, `Expected 405 for ${method}`);
        assert.equal(res.headers.allow, 'GET, HEAD');
      }

      // Representative MIME types
      const mimeExpectations = [
        ['/assets/app.css', 'text/css; charset=utf-8'],
        ['/assets/app.js', 'text/javascript; charset=utf-8'],
        ['/assets/data.json', 'application/json; charset=utf-8'],
        ['/assets/feed.xml', 'application/xml; charset=utf-8'],
        ['/assets/blog.rss', 'application/rss+xml; charset=utf-8'],
        ['/assets/logo.svg', 'image/svg+xml'],
        ['/assets/pixel.png', 'image/png'],
        ['/assets/pic.webp', 'image/webp'],
        ['/assets/font.woff2', 'font/woff2'],
        ['/pagefind/pagefind.wasm', 'application/wasm'],
        ['/pagefind/index.pf_meta', 'application/octet-stream'],
        ['/downloads/spec.pdf', 'application/pdf'],
        ['/robots.txt', 'text/plain; charset=utf-8'],
      ];
      for (const [reqPath, expectedMime] of mimeExpectations) {
        const res = await rawHttpRequest({ port, requestPath: reqPath });
        assert.equal(res.status, 200, `Expected 200 for ${reqPath}`);
        assert.equal(res.headers['content-type'], expectedMime, `MIME mismatch for ${reqPath}`);
      }

      // Percent-encoded filename, empty file, and large streamed file (> 64 KiB)
      const spaced = await rawHttpRequest({ port, requestPath: '/assets/hello%20world.txt?v=1' });
      assert.equal(spaced.status, 200);
      assert.equal(spaced.text, 'spaced content');

      const empty = await rawHttpRequest({ port, requestPath: '/assets/empty.txt' });
      assert.equal(empty.status, 200);
      assert.equal(empty.headers['content-length'], '0');
      assert.equal(empty.body.length, 0);

      const large = await rawHttpRequest({ port, requestPath: '/assets/large.bin' });
      assert.equal(large.status, 200);
      assert.equal(large.headers['content-length'], String(largePayload.length));
      assert.deepEqual(large.body, largePayload);
    } finally {
      await handle.stop();
    }

    // Fallback plain 404 when output root has no 404.html or when 404.html is a directory
    const bareDir = path.join(root, 'bare-dist');
    writeFile(bareDir, 'index.html', '<h1>Bare</h1>');
    mkdirSync(path.join(bareDir, '404.html'), { recursive: true });
    const barePort = await reserveFreePort();
    const bareHandle = await runServeCommand({
      args: ['--no-open', '--output', bareDir, '--port', String(barePort)],
      cwd: root,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    try {
      const res = await rawHttpRequest({ port: barePort, requestPath: '/missing' });
      assert.equal(res.status, 404);
      assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
      assert.match(res.text, /Not Found/);
    } finally {
      await bareHandle.stop();
    }
  });
});

test('security boundaries block path traversal, encoded separators, null bytes, prefix-collision/escaping/looping/dangling symlinks', async () => {
  await withTempDir(async (root) => {
    const outsideSecret = writeFile(root, 'outside/secret.txt', 'TOP-SECRET-OUTSIDE-CONTENT');
    const prefixSecret = writeFile(root, 'dist-secret/secret.txt', 'PREFIX-COLLISION-SECRET');
    writeFile(root, 'outside-dir/index.html', 'OUTSIDE-DIR-INDEX-SECRET');
    writeFile(root, 'outside-dir/leak.txt', 'OUTSIDE-DIR-FILE-SECRET');
    const outside404 = writeFile(root, 'outside/fake-404.html', 'OUTSIDE-404-SECRET');

    const siteDir = path.join(root, 'dist');
    writeFile(siteDir, 'index.html', '<h1>Safe Home</h1>');
    writeFile(siteDir, 'inside.txt', 'SAFE-INSIDE-CONTENT');
    mkdirSync(path.join(siteDir, 'sub'), { recursive: true });
    symlinkSync(outsideSecret, path.join(siteDir, 'escape-file.txt'));
    symlinkSync(prefixSecret, path.join(siteDir, 'prefix-escape.txt'));
    symlinkSync(path.join(root, 'dist-secret'), path.join(siteDir, 'prefix-escape-dir'));
    symlinkSync(path.join(root, 'outside-dir'), path.join(siteDir, 'escape-dir'));
    symlinkSync(outsideSecret, path.join(siteDir, 'sub', 'index.html'));
    symlinkSync(outside404, path.join(siteDir, '404.html'));
    symlinkSync(path.join(siteDir, 'inside.txt'), path.join(siteDir, 'safe-link.txt'));
    symlinkSync(path.join(siteDir, 'never-exists.txt'), path.join(siteDir, 'dangling-link.txt'));
    symlinkSync(path.join(siteDir, 'loop-b'), path.join(siteDir, 'loop-a'));
    symlinkSync(path.join(siteDir, 'loop-a'), path.join(siteDir, 'loop-b'));

    const port = await reserveFreePort();
    const handle = await runServeCommand({
      args: ['--no-open', '--output', siteDir, '--port', String(port)],
      cwd: root,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    try {
      // Path traversal (raw unnormalized paths and percent-encoded dots) -> 403
      for (const reqPath of [
        '/../outside/secret.txt',
        '/../dist-secret/secret.txt',
        '/sub/../../outside/secret.txt',
        '/%2e%2e/outside/secret.txt',
        '/sub/%2e%2e/%2e%2e/outside/secret.txt',
        '/.',
        '/%2e',
      ]) {
        const res = await rawHttpRequest({ port, requestPath: reqPath });
        assert.equal(res.status, 403, `Expected 403 for traversal ${reqPath}, got ${res.status}`);
        assert.doesNotMatch(res.text, /SECRET/);
      }

      // Encoded separators, null bytes, and malformed percent-encoding -> 400
      for (const reqPath of [
        '/%2e%2e%2foutside/secret.txt',
        '/sub%2f..%2foutside/secret.txt',
        '/sub%5c..%5coutside/secret.txt',
        '/inside.txt%00.html',
        '/%ZZ',
      ]) {
        const res = await rawHttpRequest({ port, requestPath: reqPath });
        assert.equal(res.status, 400, `Expected 400 for malformed/encoded ${reqPath}, got ${res.status}`);
        assert.doesNotMatch(res.text, /SECRET/);
      }

      // Escaping symlinks (including sibling prefix-collision dist-secret/) and symlink loops -> 403
      for (const reqPath of [
        '/escape-file.txt',
        '/escape-file.txt/',
        '/prefix-escape.txt',
        '/prefix-escape-dir',
        '/prefix-escape-dir/secret.txt',
        '/escape-dir',
        '/escape-dir/',
        '/escape-dir/leak.txt',
        '/escape-dir/nonexistent/deep/file.html',
        '/sub/',
        '/loop-a',
      ]) {
        const res = await rawHttpRequest({ port, requestPath: reqPath });
        assert.equal(res.status, 403, `Expected 403 for blocked symlink ${reqPath}, got ${res.status}`);
        assert.doesNotMatch(res.text, /SECRET/);
      }

      // Dangling symlink returns 404 (not 500)
      const danglingRes = await rawHttpRequest({ port, requestPath: '/dangling-link.txt' });
      assert.equal(danglingRes.status, 404);

      // Escaping 404.html symlink must NOT leak outside file; falls back to plain 404
      const missingRes = await rawHttpRequest({ port, requestPath: '/missing-page' });
      assert.equal(missingRes.status, 404);
      assert.equal(missingRes.headers['content-type'], 'text/plain; charset=utf-8');
      assert.doesNotMatch(missingRes.text, /SECRET/);

      // In-root symlink remains allowed
      const safeLink = await rawHttpRequest({ port, requestPath: '/safe-link.txt' });
      assert.equal(safeLink.status, 200);
      assert.equal(safeLink.text, 'SAFE-INSIDE-CONTENT');
    } finally {
      await handle.stop();
    }
  });
});

test('default port 8000 and fallback, explicit busy port, IPv4/IPv6 host serving + link output, and browser auto-open vs --no-open', async () => {
  await withTempDir(async (root) => {
    writeFile(root, 'dist/index.html', '<h1>Ports & Links</h1>');

    // 1. Default port uses 8000 when free, then falls back to another free port when 8000 is occupied
    let port8000Holder = null;
    try {
      const firstDefault = await runServeCommand({
        args: ['--no-open'],
        cwd: root,
        stdout: createBufferStream(),
        waitForSignal: false,
      });
      port8000Holder = firstDefault;
      if (firstDefault.port === 8000) {
        const res8000 = await rawHttpRequest({ port: 8000, requestPath: '/' });
        assert.equal(res8000.status, 200);
        assert.equal(res8000.text, '<h1>Ports & Links</h1>');
      }

      // With 8000 now guaranteed busy, a second default serve must fall back and still serve HTTP
      const openedUrls = [];
      const out = createBufferStream();
      const fallback = await runServeCommand({
        args: [],
        cwd: root,
        stdout: out,
        openUrl: (url) => openedUrls.push(url),
        waitForSignal: false,
      });
      try {
        assert.notEqual(fallback.port, 8000, 'Default serve must fall back when port 8000 is busy');
        assert.deepEqual(openedUrls, [`http://127.0.0.1:${fallback.port}/`]);
        assert.match(out.toString(), new RegExp(`^Local:\\s+http://127\\.0\\.0\\.1:${fallback.port}/$`, 'm'));
        assert.doesNotMatch(out.toString(), /^Network:/m);
        const resFallback = await rawHttpRequest({ port: fallback.port, requestPath: '/' });
        assert.equal(resFallback.status, 200);
      } finally {
        await fallback.stop();
      }
    } finally {
      if (port8000Holder) await port8000Holder.stop();
    }

    // 2. Explicit busy port fails with exit 1; explicit free port works and --no-open suppresses openUrl
    const busy = await occupyPort('127.0.0.1', 0);
    try {
      const errStream = createBufferStream();
      const code = await runCli(['serve', '--no-open', '--port', String(busy.port)], {
        cwd: root,
        stdout: createBufferStream(),
        stderr: errStream,
        serveDeps: { waitForSignal: false },
      });
      assert.equal(code, 1);
      assert.match(errStream.toString(), /Error \[serve\]/);
      assert.match(errStream.toString(), new RegExp(String(busy.port)));
    } finally {
      await busy.close();
    }

    const openedNoOpen = [];
    const freePort = await reserveFreePort();
    const explicitHandle = await runServeCommand({
      args: ['--no-open', '--port', String(freePort)],
      cwd: root,
      stdout: createBufferStream(),
      openUrl: (url) => openedNoOpen.push(url),
      waitForSignal: false,
    });
    try {
      assert.equal(explicitHandle.port, freePort);
      assert.deepEqual(openedNoOpen, []);
    } finally {
      await explicitHandle.stop();
    }

    // 3. --host 0.0.0.0 serves HTTP, prints distinct Local: + Network:, opens Local: (not 0.0.0.0),
    //    and omits Network: when no external IPv4 exists
    const fakeInterfaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
    };
    const netPort = await reserveFreePort('0.0.0.0');
    const netOut = createBufferStream();
    const netOpened = [];
    const netHandle = await runServeCommand({
      args: ['--host', '0.0.0.0', '--port', String(netPort)],
      cwd: root,
      stdout: netOut,
      openUrl: (url) => netOpened.push(url),
      interfaces: fakeInterfaces,
      waitForSignal: false,
    });
    try {
      assert.match(netOut.toString(), new RegExp(`^Local:\\s+http://127\\.0\\.0\\.1:${netPort}/$`, 'm'));
      assert.match(netOut.toString(), new RegExp(`^Network:\\s+http://192\\.168\\.1\\.50:${netPort}/$`, 'm'));
      assert.deepEqual(netOpened, [`http://127.0.0.1:${netPort}/`]);
      const res = await rawHttpRequest({ host: '127.0.0.1', port: netPort, requestPath: '/' });
      assert.equal(res.status, 200);
    } finally {
      await netHandle.stop();
    }

    const loOnlyPort = await reserveFreePort('0.0.0.0');
    const loOnlyOut = createBufferStream();
    const loOnlyHandle = await runServeCommand({
      args: ['--no-open', '--host=0.0.0.0', `--port=${loOnlyPort}`],
      cwd: root,
      stdout: loOnlyOut,
      interfaces: { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] },
      waitForSignal: false,
    });
    try {
      assert.doesNotMatch(loOnlyOut.toString(), /^Network:/m);
    } finally {
      await loOnlyHandle.stop();
    }

    // 4. --host localhost serves HTTP and keeps localhost in Local:
    const lhPort = await reserveFreePort('127.0.0.1');
    const lhOut = createBufferStream();
    const lhHandle = await runServeCommand({
      args: ['--no-open', '--host', 'localhost', '--port', String(lhPort)],
      cwd: root,
      stdout: lhOut,
      waitForSignal: false,
    });
    try {
      assert.match(lhOut.toString(), new RegExp(`^Local:\\s+http://localhost:${lhPort}/$`, 'm'));
      assert.doesNotMatch(lhOut.toString(), /^Network:/m);
      const res = await rawHttpRequest({ host: 'localhost', port: lhPort, requestPath: '/' });
      assert.equal(res.status, 200);
    } finally {
      await lhHandle.stop();
    }

    // 5. IPv6 bindings (::1 and ::) format bracketed URLs, print Network: for ::, and serve HTTP over ::1
    let ipv6Supported = true;
    try {
      const v6Port = await reserveFreePort('::1');
      const v6Out = createBufferStream();
      const v6Handle = await runServeCommand({
        args: ['--no-open', '--host=[::1]', `--port=${v6Port}`],
        cwd: root,
        stdout: v6Out,
        waitForSignal: false,
      });
      try {
        assert.match(v6Out.toString(), new RegExp(`^Local:\\s+http://\\[::1\\]:${v6Port}/$`, 'm'));
        assert.doesNotMatch(v6Out.toString(), /^Network:/m);
        const res = await rawHttpRequest({ host: '::1', port: v6Port, requestPath: '/' });
        assert.equal(res.status, 200);
        assert.equal(res.text, '<h1>Ports & Links</h1>');
      } finally {
        await v6Handle.stop();
      }
    } catch (err) {
      if (err?.code === 'EADDRNOTAVAIL' || err?.code === 'EAFNOSUPPORT') ipv6Supported = false;
      else throw err;
    }

    if (ipv6Supported) {
      const v6AnyPort = await reserveFreePort('::');
      const v6AnyOut = createBufferStream();
      const v6AnyHandle = await runServeCommand({
        args: ['--no-open', '--host', '::', '--port', String(v6AnyPort)],
        cwd: root,
        stdout: v6AnyOut,
        interfaces: {
          lo: [{ address: '::1', family: 'IPv6', internal: true }],
          eth0: [{ address: '2001:db8::42', family: 'IPv6', internal: false }],
        },
        waitForSignal: false,
      });
      try {
        assert.match(v6AnyOut.toString(), new RegExp(`^Local:\\s+http://\\[::1\\]:${v6AnyPort}/$`, 'm'));
        assert.match(v6AnyOut.toString(), new RegExp(`^Network:\\s+http://\\[2001:db8::42\\]:${v6AnyPort}/$`, 'm'));
        const res = await rawHttpRequest({ host: '::1', port: v6AnyPort, requestPath: '/' });
        assert.equal(res.status, 200);
      } finally {
        await v6AnyHandle.stop();
      }
    }

    // 6. Binding a specific non-loopback host serves on it without duplicating Network:
    const hostExternalV4 = Object.values(os.networkInterfaces())
      .flat()
      .find((info) => info && !info.internal && (info.family === 'IPv4' || info.family === 4) && !info.address.startsWith('169.254.'));
    if (hostExternalV4) {
      const specificPort = await reserveFreePort(hostExternalV4.address);
      const specificOut = createBufferStream();
      const specificHandle = await runServeCommand({
        args: ['--no-open', '--host', hostExternalV4.address, '--port', String(specificPort)],
        cwd: root,
        stdout: specificOut,
        waitForSignal: false,
      });
      try {
        assert.match(specificOut.toString(), new RegExp(`^Local:\\s+http://${hostExternalV4.address.replaceAll('.', '\\.')}:${specificPort}/$`, 'm'));
        assert.doesNotMatch(specificOut.toString(), /^Network:/m);
        const res = await rawHttpRequest({ host: hostExternalV4.address, port: specificPort, requestPath: '/' });
        assert.equal(res.status, 200);
      } finally {
        await specificHandle.stop();
      }
    }

    // 7. Unbindable address fails cleanly with exit 1
    const bindErr = createBufferStream();
    const bindCode = await runCli(['serve', '--no-open', '--host', '192.0.2.1', '--port', '41234'], {
      cwd: root,
      stdout: createBufferStream(),
      stderr: bindErr,
      serveDeps: { waitForSignal: false },
    });
    assert.equal(bindCode, 1);
    assert.match(bindErr.toString(), /Error \[serve\]/);
    assert.match(bindErr.toString(), /192\.0\.2\.1/);
  });
});

test('real CLI subprocess tolerates missing browser opener without --no-open and stops cleanly with exit 0 on SIGINT and SIGTERM', async () => {
  await withTempDir(async (root) => {
    writeFile(root, 'dist/index.html', '<h1>Signal Test</h1>');

    // Without --no-open and with empty PATH (no xdg-open/open), serve must not crash
    const headlessPort = await reserveFreePort();
    const headlessProc = spawnServeSubprocess(['--port', String(headlessPort)], root, { env: { PATH: '' } });
    try {
      const ready = await headlessProc.waitForReady();
      assert.equal(ready.localUrl, `http://127.0.0.1:${headlessPort}/`);
      const res = await rawHttpRequest({ port: headlessPort, requestPath: '/' });
      assert.equal(res.status, 200);
      headlessProc.child.kill('SIGTERM');
      const exit = await headlessProc.waitForExit();
      assert.equal(exit.code, 0, `Headless auto-open should exit 0 on SIGTERM: ${exit.stderr}`);
      assert.equal(exit.stderr, '');
    } finally {
      if (headlessProc.child.exitCode === null && headlessProc.child.signalCode === null) {
        try { headlessProc.child.kill('SIGKILL'); } catch {}
      }
    }

    for (const signalName of ['SIGINT', 'SIGTERM']) {
      const port = await reserveFreePort();
      const proc = spawnServeSubprocess(['--no-open', '--port', String(port)], root);
      try {
        const ready = await proc.waitForReady();
        assert.equal(ready.localUrl, `http://127.0.0.1:${port}/`);
        const res = await rawHttpRequest({ port, requestPath: '/' });
        assert.equal(res.status, 200);
        assert.equal(res.text, '<h1>Signal Test</h1>');

        proc.child.kill(signalName);
        const exit = await proc.waitForExit();
        assert.equal(exit.code, 0, `${signalName} should exit 0, got code=${exit.code} signal=${exit.signal}\n${exit.stderr}`);
        assert.equal(exit.stderr, '');
        await assert.rejects(() => rawHttpRequest({ port, requestPath: '/' }));
      } finally {
        if (proc.child.exitCode === null && proc.child.signalCode === null) {
          try { proc.child.kill('SIGKILL'); } catch {}
        }
      }
    }
  });
});

test('gutendocs serve runs offline without WordPress, never auto-builds, and coexists with an active edit.lock', async () => {
  await withTempDir(async (root) => {
    writeFile(root, 'docs/pages/index.md', '---\ntitle: Unbuilt Newer Edit\n---\n\nUNBUILT_MD_CHANGE\n');
    writeFile(root, 'dist/index.html', '<h1>Previously Built Static Output</h1>');
    const editLockPath = writeFile(
      root,
      '.gutendocs/wordpress/edit.lock',
      JSON.stringify({ pid: process.pid, token: 'active-edit-token', purpose: 'edit', port: 45999 }),
    );
    const lockBytesBefore = readFileSync(editLockPath);

    const port = await reserveFreePort();
    const handle = await runServeCommand({
      args: ['--no-open', '--port', String(port)],
      cwd: root,
      stdout: createBufferStream(),
      waitForSignal: false,
    });
    try {
      const res = await rawHttpRequest({ port, requestPath: '/' });
      assert.equal(res.status, 200);
      assert.equal(res.text, '<h1>Previously Built Static Output</h1>');
      assert.doesNotMatch(res.text, /UNBUILT_MD_CHANGE/);
      assert.deepEqual(readFileSync(editLockPath), lockBytesBefore, 'serve must not touch active edit.lock');
      assert.deepEqual(
        readdirSync(path.join(root, '.gutendocs', 'wordpress')),
        ['edit.lock'],
        'serve must not write any files under .gutendocs/',
      );
      assert.equal(existsSync(path.join(root, '.gutendocs', 'wordpress', 'db')), false);
    } finally {
      await handle.stop();
    }
  });
});
