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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEditCommand, runPreviewCommand } from '../../src/cli/commands/edit.js';
import { runCli } from '../../src/cli/index.js';
import { computeBasePostId } from '../../src/playground/index.js';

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

function writeNewcomerFixture(dir) {
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title: 'GD16 Acceptance Handbook' }, null, 2),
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
  'E2E acceptance: same fixture through check (fail -> fix -> pass), shared edit + preview session, and build',
  { timeout: 180_000 },
  async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd16-e2e-'));
    const dir = path.join(outer, 'project');
    mkdirSync(dir, { recursive: true });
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

      // 3. Run `gutendocs edit`, reuse via `gutendocs preview`, save edit, and verify both home & draft on live local WP frontend
      let editHandle = null;
      try {
        editHandle = await runEditCommand({
          args: ['--no-open'],
          cwd: dir,
          stdout: createBufferStream(),
          waitForSignal: false,
        });
        assert.equal(editHandle.reused, false);
        assert.equal(editHandle.session.importedCount, 3);
        const homeId = computeBasePostId('page', 'index');
        assert.equal(editHandle.session.keyToPostId['pages/index'], homeId);

        const prevOut = createBufferStream();
        const previewReuse = await runPreviewCommand({
          args: ['--no-open'],
          cwd: dir,
          stdout: prevOut,
          waitForSignal: true,
        });
        assert.equal(previewReuse.reused, true);
        assert.equal(previewReuse.links.localUrl, `${editHandle.session.playgroundOrigin}/`);
        assert.equal(existsSync(path.join(dir, 'dist')), false, 'local preview must not build dist/');

        const origin = editHandle.session.playgroundOrigin;
        const editorRes = await fetch(`${origin}/wp-admin/post.php?post=${homeId}&action=edit`, {
          redirect: 'manual',
        });
        assert.equal(editorRes.status, 200);
        const cookieJar = collectCookieJar(new Map(), editorRes);
        const editorHtml = await editorRes.text();
        const nonceMatch =
          editorHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i)
          || editorHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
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
            'X-Gutendocs-Base-Hash': baseHash,
          },
          body: JSON.stringify({ content: editedContent }),
        });
        assert.equal(saveRes.status, 200);

        // Immediately verify updated home page and draft page render natively on the local WP frontend
        const homeFrontend = await fetch(previewReuse.links.localUrl, { redirect: 'manual' });
        assert.equal(homeFrontend.status, 200);
        assert.match(await homeFrontend.text(), /to get started today\./);

        const draftFrontend = await fetch(`${origin}/roadmap/`, { redirect: 'manual' });
        assert.equal(draftFrontend.status, 200);
        assert.match(await draftFrontend.text(), /Draft roadmap notes for reviewers only\./);
      } finally {
        if (editHandle) await editHandle.stop();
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
      assert.match(builtStubHtml, /http-equiv="refresh"/i);
      assert.match(builtStubHtml, /\.\.\/guide\//);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  },
);
