import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPreviewCommand } from '../../src/cli/commands/preview.js';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import {
  computeBasePostId,
  startEditGateway,
  startPlaygroundSession,
} from '../../src/playground/index.js';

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

function collectCookieJar(existingJar, response) {
  const jar = new Map(existingJar);
  const setCookies = response.headers.getSetCookie?.() ?? [];
  for (const header of setCookies) {
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      jar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
    }
  }
  return jar;
}

function formatCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function httpRequest({ host = '127.0.0.1', port, method = 'GET', reqPath = '/' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, method, path: reqPath, headers: { Connection: 'close' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function assertConnectionRefused(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Expected ${host}:${port} to be closed`));
    });
    socket.once('error', (err) => {
      assert.equal(err.code, 'ECONNREFUSED');
      resolve();
    });
  });
}

function writeNewcomerFixture(dir) {
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'GD16 Acceptance Handbook',
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'badge.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2563eb"/></svg>\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Welcome',
      'order: 1',
      '---',
      '',
      'Read the [Broken Guide](missing-guide.md) to get started.',
      '',
      '![Handbook Badge](badge.svg)',
      '',
      ':::note[Quick Tip]',
      'Built-in callouts round-trip cleanly through Gutenberg.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'guide.md'),
    [
      '---',
      'title: Setup Guide',
      'order: 2',
      'aliases:',
      '  - /old-guide/',
      '---',
      '',
      '## Install',
      '',
      'Run `npm install` to configure the workspace.',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'roadmap.md'),
    [
      '---',
      'title: Upcoming Roadmap',
      'order: 3',
      'status: draft',
      '---',
      '',
      'Draft roadmap notes for reviewers only.',
      '',
    ].join('\n'),
    'utf8',
  );
}

test(
  'GD-16 E2E acceptance: same fixture through check (fail -> fix -> pass), live edit round-trip, build, and preview',
  { timeout: 180_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd16-e2e-'));
    try {
      writeNewcomerFixture(dir);

      // 1. `gutendocs check` catches the broken internal link before publishing (zero writes, zero network)
      const beforeCheck = snapshotTree(dir);
      const origFetch = globalThis.fetch;
      const origConnect = net.Socket.prototype.connect;
      globalThis.fetch = async (url) => {
        throw new Error(`Unexpected fetch during gutendocs check: ${String(url)}`);
      };
      net.Socket.prototype.connect = function trappedConnect(...args) {
        throw new Error(`Unexpected socket connect during gutendocs check: ${JSON.stringify(args[0])}`);
      };
      let failCode;
      const failOut = createBufferStream();
      const failErr = createBufferStream();
      try {
        failCode = await runCli(['check'], { cwd: dir, stdout: failOut, stderr: failErr });
      } finally {
        globalThis.fetch = origFetch;
        net.Socket.prototype.connect = origConnect;
      }

      assert.equal(failCode, 1);
      assert.equal(failOut.toString(), 'Checked 3 documents. 1 error, 0 warnings.\n');
      assert.match(
        failErr.toString(),
        /^docs\/pages\/index\.md:6:\d+: error \[broken-link\] target="missing-guide\.md" .* Fix: /,
      );
      assert.deepEqual(snapshotTree(dir), beforeCheck, 'gutendocs check must perform zero disk writes');

      // 2. Repair the broken link -> `gutendocs check` passes cleanly (exit 0, 0 errors, 0 warnings)
      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(
        indexPath,
        readFileSync(indexPath, 'utf8').replace('missing-guide.md', 'guide.md'),
        'utf8',
      );
      const passOut = createBufferStream();
      const passErr = createBufferStream();
      const passCode = await runCli(['check'], { cwd: dir, stdout: passOut, stderr: passErr });
      assert.equal(passCode, 0, passErr.toString());
      assert.equal(passErr.toString(), '');
      assert.equal(passOut.toString(), 'Checked 3 documents. 0 errors, 0 warnings.\n');

      // 3. Run the same fixture through `gutendocs edit` (Playground + Gateway + Gutenberg REST save round-trip)
      const config = loadConfig(dir);
      let session = null;
      let gateway = null;
      try {
        session = await startPlaygroundSession({
          config,
          mode: 'edit',
          includeDrafts: true,
        });
        assert.equal(session.importedCount, 3);
        const homeId = computeBasePostId('page', 'index');
        assert.equal(session.homePostId, homeId);

        gateway = await startEditGateway({
          session,
          host: '127.0.0.1',
          port: 0,
        });
        const origin = gateway.localOrigin;
        const { token } = gateway.issueLaunchUrl(origin);
        const loginRes = await fetch(`${origin}/_gutendocs/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({ token }),
        });
        assert.equal(loginRes.status, 200);
        const loginJson = await loginRes.json();
        const cookieJar = collectCookieJar(new Map(), loginRes);

        const editorRes = await fetch(`${origin}${loginJson.redirect}`, {
          redirect: 'manual',
          headers: { Cookie: formatCookieHeader(cookieJar) },
        });
        assert.equal(editorRes.status, 200);
        const editorHtml = await editorRes.text();
        const nonceMatch =
          editorHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
          editorHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
        assert.ok(nonceMatch, 'Expected WP REST nonce in editor HTML');
        const restNonce = nonceMatch[1];

        const statusRes = await fetch(`${origin}/wp-json/gutendocs/v1/status/${homeId}`, {
          headers: { Cookie: formatCookieHeader(cookieJar), 'X-WP-Nonce': restNonce },
        });
        assert.equal(statusRes.status, 200);
        const statusJson = await statusRes.json();
        const baseHash = statusJson.currentHash;

        const postGetRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}?context=edit`, {
          headers: { Cookie: formatCookieHeader(cookieJar), 'X-WP-Nonce': restNonce },
        });
        assert.equal(postGetRes.status, 200);
        const postJson = await postGetRes.json();
        const rawContent = postJson.content?.raw ?? '';
        assert.match(rawContent, /to get started\./);
        assert.match(rawContent, /wp:gutendocs\/callout/);

        const editedContent = rawContent.replace('to get started.', 'to get started today.');
        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}`, {
          method: 'POST',
          headers: {
            Cookie: formatCookieHeader(cookieJar),
            Origin: origin,
            'Content-Type': 'application/json',
            'X-WP-Nonce': restNonce,
            'X-Gutendocs-Key': statusJson.key,
            'X-Gutendocs-Source-Generation': statusJson.sourceGeneration,
            'X-Gutendocs-Base-Hash': baseHash,
          },
          body: JSON.stringify({ content: editedContent }),
        });
        assert.equal(saveRes.status, 200);
        const savedJson = await saveRes.json();
        assert.notEqual(savedJson.gutendocs?.baseHash, baseHash);
      } finally {
        if (gateway) await gateway.stop();
        if (session) await session.stop();
      }

      // Untouched directive & image bytes preserved verbatim on disk, and `gutendocs check` still passes
      const afterEditMd = readFileSync(indexPath, 'utf8');
      assert.match(afterEditMd, /Read the \[Broken Guide\]\(guide\.md\) to get started today\./);
      assert.match(afterEditMd, /!\[Handbook Badge\]\(badge\.svg\)/);
      assert.match(afterEditMd, /:::note\[Quick Tip\]\nBuilt-in callouts round-trip cleanly through Gutenberg\.\n:::/);

      const postEditOut = createBufferStream();
      const postEditErr = createBufferStream();
      const postEditCode = await runCli(['check'], { cwd: dir, stdout: postEditOut, stderr: postEditErr });
      assert.equal(postEditCode, 0, postEditErr.toString());
      assert.equal(postEditErr.toString(), '');
      assert.equal(postEditOut.toString(), 'Checked 3 documents. 0 errors, 0 warnings.\n');

      // 4. `gutendocs build` (production: excludes draft, emits redirect stub + 404.html)
      const buildOut = createBufferStream();
      const buildErr = createBufferStream();
      const buildCode = await runCli(['build'], { cwd: dir, stdout: buildOut, stderr: buildErr });
      assert.equal(buildCode, 0, buildErr.toString());
      assert.match(buildOut.toString(), /Built 2 pages/);

      const distDir = path.join(dir, 'dist');
      assert.equal(existsSync(path.join(distDir, 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guide', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'old-guide', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'roadmap', 'index.html')), false, 'draft must be excluded from default build');

      const builtStubHtml = readFileSync(path.join(distDir, 'old-guide', 'index.html'), 'utf8');
      const hasBuilt404 = existsSync(path.join(distDir, '404.html'));
      const built404Html = hasBuilt404 ? readFileSync(path.join(distDir, '404.html'), 'utf8') : null;
      assert.match(builtStubHtml, /http-equiv="refresh"/i);
      assert.match(builtStubHtml, /\.\.\/guide\//);

      // 5. `gutendocs preview --no-open` verifies corrected page, verbatim redirect stub, and real 404
      const prevOut = createBufferStream();
      const prevErr = createBufferStream();
      const previewSession = await runPreviewCommand({
        args: ['--no-open'],
        cwd: dir,
        stdout: prevOut,
        stderr: prevErr,
        waitForSignal: false,
      });
      try {
        assert.equal(prevErr.toString(), '');
        const { port } = previewSession.preview;

        const homeRes = await httpRequest({ port, reqPath: '/' });
        assert.equal(homeRes.statusCode, 200);
        assert.match(homeRes.text, /to get started today\./);
        assert.match(homeRes.text, /href="guide\/"/);

        const stubRes = await httpRequest({ port, reqPath: '/old-guide/' });
        assert.equal(stubRes.statusCode, 200);
        assert.equal(stubRes.headers['content-type'], 'text/html; charset=utf-8');
        assert.equal(stubRes.text, builtStubHtml, 'redirect stub must be served verbatim');

        const missingRes = await httpRequest({ port, reqPath: '/does-not-exist/' });
        assert.equal(missingRes.statusCode, 404);
        assert.doesNotMatch(missingRes.text, /to get started today\./, 'missing route must never fall back to index.html');
        if (hasBuilt404) {
          assert.equal(missingRes.headers['content-type'], 'text/html; charset=utf-8');
          assert.equal(missingRes.text, built404Html);
        } else {
          assert.equal(missingRes.headers['content-type'], 'text/plain; charset=utf-8');
          assert.equal(missingRes.text, '404 Not Found\n');
        }

        const draftExcludedRes = await httpRequest({ port, reqPath: '/roadmap/' });
        assert.equal(draftExcludedRes.statusCode, 404);
      } finally {
        await previewSession.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'GD-16 E2E acceptance: build --include-drafts and loopback preview serve draft pages with warning',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd16-draft-e2e-'));
    try {
      writeNewcomerFixture(dir);
      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(
        indexPath,
        readFileSync(indexPath, 'utf8').replace('missing-guide.md', 'guide.md'),
        'utf8',
      );

      const draftBuildOut = createBufferStream();
      const draftBuildErr = createBufferStream();
      const draftBuildCode = await runCli(['build', '--include-drafts'], {
        cwd: dir,
        stdout: draftBuildOut,
        stderr: draftBuildErr,
      });
      assert.equal(draftBuildCode, 0, draftBuildErr.toString());
      assert.match(draftBuildOut.toString(), /Built 3 pages.*includes drafts/);

      const draftPrevOut = createBufferStream();
      const draftPrevErr = createBufferStream();
      const draftSession = await runPreviewCommand({
        args: ['--host', '127.0.0.1', '--no-open'],
        cwd: dir,
        stdout: draftPrevOut,
        stderr: draftPrevErr,
        waitForSignal: false,
      });
      const draftPort = draftSession.preview.port;
      try {
        const draftWarnLines = draftPrevErr.toString().trim().split('\n').filter(Boolean);
        assert.equal(draftWarnLines.length, 1, `expected single draft warning line, got: ${draftPrevErr.toString()}`);
        assert.match(draftWarnLines[0], /^Warning:/);
        assert.match(draftWarnLines[0], /draft/i);
        assert.match(draftWarnLines[0], /deploy|--include-drafts/i);
        assert.match(draftPrevOut.toString(), /includes drafts/);
        assert.match(draftPrevOut.toString(), new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${draftPort}/`));
        assert.doesNotMatch(draftPrevOut.toString(), /^Network:/m, 'loopback --host 127.0.0.1 must omit Network URL');

        const draftPageRes = await httpRequest({ port: draftPort, reqPath: '/roadmap/' });
        assert.equal(draftPageRes.statusCode, 200);
        assert.match(draftPageRes.text, /Draft roadmap notes for reviewers only\./);
      } finally {
        await draftSession.stop();
      }
      await assertConnectionRefused('127.0.0.1', draftPort);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
