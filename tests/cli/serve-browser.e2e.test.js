import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/index.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
      : false;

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

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function spawnServe(args, cwd) {
  const child = spawn(process.execPath, [CLI_ENTRY, 'serve', ...args], {
    cwd,
    env: { ...process.env, LANG: 'en_US.UTF-8', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const waitForReady = (timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for gutendocs serve.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      timer.unref?.();

      const check = () => {
        const match = /^Local:\s+(http:\/\/[^\s]+)$/m.exec(stdout);
        if (match) {
          clearTimeout(timer);
          child.stdout.off('data', check);
          child.off('exit', onExit);
          resolve(match[1]);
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

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { code: child.exitCode, signal: child.signalCode, stdout, stderr };
    }
    child.kill('SIGTERM');
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Timed out stopping gutendocs serve.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 10_000);
      timer.unref?.();
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
  };

  return { waitForReady, stop };
}

test(
  'built site served by gutendocs serve --output from outside the project works end-to-end in Chromium (assets, Pagefind search, static/ root files, trailing-slash & HTML redirect aliases, 404 fallback + 404.html)',
  { skip: SKIP_REASON, timeout: 180_000 },
  async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-serve-e2e-'));
    const projectDir = path.join(root, 'site');
    const exportDir = path.join(root, 'exported-dist');
    const outsideCwd = path.join(root, 'outside-cwd');
    let serveProc = null;
    let browser = null;

    try {
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(projectDir, 'static'), { recursive: true });
      mkdirSync(outsideCwd, { recursive: true });

      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'Serve E2E Docs',
            staticFiles: ['verify.txt', 'root-badge.svg'],
          },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(path.join(projectDir, 'static', 'verify.txt'), 'static-root-ok-74\n', 'utf8');
      writeFileSync(
        path.join(projectDir, 'static', 'root-badge.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#16a34a"/></svg>\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'badge.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563eb"/></svg>\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Welcome',
          'order: 1',
          '---',
          '',
          'Explore the [Setup Guide](guide.md) to verify static serving.',
          '',
          '![Built Badge](badge.svg)',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'guide.md'),
        [
          '---',
          'title: Setup Guide',
          'order: 2',
          'aliases:',
          '  - /old-guide/',
          '---',
          '',
          'Unique searchable token: zephyr-serve-token-74.',
          '',
        ].join('\n'),
        'utf8',
      );

      // 1. Build the static site to an external --output folder via real CLI
      const buildErr = createBufferStream();
      const buildCode = await runCli(['build', '--output', exportDir], {
        cwd: projectDir,
        stdout: createBufferStream(),
        stderr: buildErr,
      });
      assert.equal(buildCode, 0, buildErr.toString());

      // 2. Serve the built folder via real CLI subprocess from outside any Gutendocs project
      const port = await reserveFreePort();
      serveProc = spawnServe(['--no-open', '--output', exportDir, '--port', String(port)], outsideCwd);
      const [localUrl, launchedBrowser] = await Promise.all([
        serveProc.waitForReady(),
        connectSharedOrLaunchChromium({ prefix: 'gd-serve-e2e-chrome-' }),
      ]);
      browser = launchedBrowser;
      assert.equal(localUrl, `http://127.0.0.1:${port}/`);

      const ctx = await createBrowserContext(browser.cdp, { width: 1280, height: 800 });
      try {
        const page = await ctx.newPage();

        // 3. Home page loads cleanly with built image and client script returning HTTP 200
        await page.goto(localUrl, { waitUntilLoad: true });
        await page.waitFor(
          () => Array.from(document.querySelectorAll('img')).every((img) => img.complete && img.naturalWidth > 0),
          { timeoutMs: 10_000, label: 'home images loaded' },
        );
        const homeState = await page.evaluate(() => ({
          heading: document.querySelector('h1')?.textContent?.trim() || '',
          builtBadgeLoaded: Array.from(document.querySelectorAll('img')).some(
            (img) => img.alt === 'Built Badge' && img.complete && img.naturalWidth > 0,
          ),
          hasSearchTrigger: Boolean(document.querySelector('[data-gutendocs-search-trigger]')),
        }));
        assert.match(homeState.heading, /Welcome/);
        assert.equal(homeState.builtBadgeLoaded, true, 'Expected built Markdown image to load in browser');
        assert.equal(homeState.hasSearchTrigger, true);
        assert.ok(
          page.responses.some((r) => r.status === 200 && r.url.endsWith('.js')),
          `Expected built client script to load with HTTP 200: ${JSON.stringify(page.responses)}`,
        );

        // 4. Real Pagefind search in Chromium finds the unique token and navigates to /guide/
        await page.evaluate(() => document.querySelector('[data-gutendocs-search-trigger]').click());
        await page.waitFor(
          () => Boolean(document.getElementById('gd-search-dialog')?.open) && document.activeElement?.classList.contains('gd-search-input'),
          { timeoutMs: 5_000, label: 'search dialog open and focused' },
        );
        await page.send('Input.insertText', { text: 'zephyr-serve-token-74' });
        await page.waitFor(
          () => document.querySelectorAll('.gd-search-results a.gd-search-result-link[href]').length > 0,
          { timeoutMs: 15_000, label: 'pagefind search result' },
        );
        const firstResultHref = await page.evaluate(
          () => document.querySelector('.gd-search-results a.gd-search-result-link[href]')?.href || '',
        );
        assert.equal(firstResultHref, `${localUrl}guide/`);

        await page.evaluate(() => document.querySelector('.gd-search-results a.gd-search-result-link[href]').click());
        await page.waitFor(
          () => window.location.pathname === '/guide/' && /zephyr-serve-token-74/.test(document.body.textContent || ''),
          { timeoutMs: 10_000, label: 'guide page navigated via search result' },
        );

        // Root-relative asset (/root-badge.svg from static/) resolves cleanly from nested /guide/
        const rootAssetLoaded = await page.evaluate(
          () => new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ ok: true, width: img.naturalWidth, height: img.naturalHeight });
            img.onerror = () => resolve({ ok: false, width: 0, height: 0 });
            img.src = '/root-badge.svg';
          }),
        );
        assert.deepEqual(rootAssetLoaded, { ok: true, width: 24, height: 24 });

        // 5. Folder URL without trailing slash redirects (301) to /guide/
        const noSlashRes = await fetch(`${localUrl}guide`, { redirect: 'manual' });
        assert.equal(noSlashRes.status, 301);
        assert.equal(noSlashRes.headers.get('location'), '/guide/');

        await page.goto(`${localUrl}guide`, { waitUntilLoad: true });
        await page.waitFor(() => window.location.pathname === '/guide/', { timeoutMs: 10_000, label: 'trailing-slash redirect' });

        // 6. HTML redirect alias works both without trailing slash (301 -> /old-guide/ -> /guide/) and with it
        await page.goto(`${localUrl}old-guide`);
        await page.waitFor(
          () => window.location.pathname === '/guide/' && /zephyr-serve-token-74/.test(document.body.textContent || ''),
          { timeoutMs: 10_000, label: 'chained trailing-slash + HTML redirect alias' },
        );

        // 7. static/ root file serves with 200 and accurate content type
        const staticRes = await fetch(`${localUrl}verify.txt`);
        assert.equal(staticRes.status, 200);
        assert.equal(staticRes.headers.get('content-type'), 'text/plain; charset=utf-8');
        assert.equal(await staticRes.text(), 'static-root-ok-74\n');

        // Verify zero browser or HTTP errors across all normal site navigations before exercising 404
        const unexpectedFailures = page.responses.filter(
          (r) => r.status >= 400 && !r.url.endsWith('/favicon.ico'),
        );
        assert.deepEqual(
          unexpectedFailures,
          [],
          `Unexpected HTTP >= 400 responses: ${JSON.stringify(unexpectedFailures)}`,
        );
        assert.deepEqual(page.pageErrors, [], `Unexpected browser page errors: ${page.pageErrors.join('; ')}`);
        assert.deepEqual(page.consoleErrors, [], `Unexpected browser console errors: ${page.consoleErrors.join('; ')}`);

        // 8. Fresh build without 404.html returns plain HTTP 404; when 404.html is present, Chromium renders it with HTTP 404
        const plainMissingRes = await fetch(`${localUrl}missing-page-74/`);
        assert.equal(plainMissingRes.status, 404);
        assert.equal(plainMissingRes.headers.get('content-type'), 'text/plain; charset=utf-8');
        assert.match(await plainMissingRes.text(), /Not Found/);

        writeFileSync(
          path.join(exportDir, '404.html'),
          '<!doctype html><html lang="en"><body><h1>Custom 404 Marker 74</h1></body></html>\n',
          'utf8',
        );
        const htmlMissingRes = await fetch(`${localUrl}missing-page-74/`);
        assert.equal(htmlMissingRes.status, 404);
        assert.equal(htmlMissingRes.headers.get('content-type'), 'text/html; charset=utf-8');

        await page.goto(`${localUrl}missing-page-74/`, { waitUntilLoad: true });
        const notFoundHeading = await page.evaluate(() => document.querySelector('h1')?.textContent?.trim() || '');
        assert.equal(notFoundHeading, 'Custom 404 Marker 74');
        assert.deepEqual(page.pageErrors, [], `Unexpected browser page errors on 404: ${page.pageErrors.join('; ')}`);
      } finally {
        await ctx.close();
      }

      const exit = await serveProc.stop();
      serveProc = null;
      assert.equal(exit.code, 0, `Expected clean SIGTERM exit 0, got code=${exit.code} signal=${exit.signal}\n${exit.stderr}`);
    } finally {
      if (serveProc) await serveProc.stop().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  },
);
