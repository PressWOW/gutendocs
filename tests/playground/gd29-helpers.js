import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';
import {
  authenticateBrowserContext,
  connectSharedOrLaunchChromium,
  createBrowserContext,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

export const EDITOR_REFRESH_WAIT_MS = 10_000;
export const SETUP_TIMEOUT_MS = 120_000;
export const TEARDOWN_TIMEOUT_MS = 30_000;
export const SCENARIO_TIMEOUT_MS = 180_000;
export const ANY_LOOPBACK_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

export const BUILTIN_BLOCK_NAMES = [
  'gutendocs/callout',
  'gutendocs/tabs',
  'gutendocs/tab',
  'gutendocs/code',
  'gutendocs/steps',
  'gutendocs/cards',
  'gutendocs/card',
  'gutendocs/since',
];

export const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
export const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export const CHROME_BINARY = findChromiumBinary();
export const GD29_SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : process.env.GUTENDOCS_SKIP_BROWSER_TESTS === '1' && !process.env.CI
      ? 'Skipped via GUTENDOCS_SKIP_BROWSER_TESTS=1'
      : !CHROME_BINARY && !process.env.CI
        ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
        : false;

function wrapGd29Page(page) {
  const inflightWpJson = new Map();
  let lastWpJsonActivityAt = Date.now();
  const unsubs = [
    page.cdp.on(page.sessionId, 'Network.requestWillBeSent', (params) => {
      if (params.requestId && String(params.request?.url || '').includes('/wp-json/')) {
        inflightWpJson.set(params.requestId, params.request.url);
        lastWpJsonActivityAt = Date.now();
      }
    }),
    page.cdp.on(page.sessionId, 'Network.loadingFinished', (params) => {
      if (inflightWpJson.delete(params.requestId)) {
        lastWpJsonActivityAt = Date.now();
      }
    }),
    page.cdp.on(page.sessionId, 'Network.loadingFailed', (params) => {
      if (inflightWpJson.delete(params.requestId)) {
        lastWpJsonActivityAt = Date.now();
      }
    }),
    page.cdp.on(page.sessionId, 'Page.frameNavigated', (params) => {
      if (params.frame && !params.frame.parentId) {
        inflightWpJson.clear();
        lastWpJsonActivityAt = Date.now();
      }
    }),
  ];

  async function waitForRestIdle({ quietMs = 500, timeoutMs = 30_000 } = {}) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) {
      if (
        inflightWpJson.size === 0
        && Date.now() - Math.max(startedAt, lastWpJsonActivityAt) >= quietMs
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for /wp-json/ requests to go idle (inflight=${JSON.stringify([...inflightWpJson.values()])})`,
    );
  }

  async function waitFor(label, predicate, timeoutMs = 20_000, pollMs = 150) {
    return page.waitFor(predicate, {
      label,
      timeoutMs,
      pollMs,
      onTimeout: async () => {
        let diag = '';
        try {
          diag = JSON.stringify(
            await page.evaluate(`
              const ed = window.wp?.data?.select('core/editor');
              const core = window.wp?.data?.select('core');
              const notices = window.wp?.data?.select('core/notices')?.getNotices?.() || [];
              const syncState = window.gutendocsEditorSync?.getState?.() || null;
              return {
                visibilityState: document.visibilityState,
                title: ed?.getEditedPostAttribute?.('title'),
                dirty: ed?.isEditedPostDirty?.(),
                hasEdits: syncState ? core?.hasEditsForEntityRecord?.('postType', syncState.postType, syncState.postId) : null,
                nonTransient: syncState ? core?.getEntityRecordNonTransientEdits?.('postType', syncState.postType, syncState.postId) : null,
                notices: notices.map((n) => ({ id: n.id, status: n.status, content: n.content })),
                syncState,
              };
            `),
          );
        } catch {}
        const pollRes = page.responses.filter((r) => String(r.url).includes('/_gutendocs/poll')).slice(-5);
        const pollReqs = page.requests.filter((r) => String(r.url).includes('/_gutendocs/poll')).length;
        const statusReqs = page.requests.filter((r) => String(r.url).includes('/gutendocs/v1/status')).slice(-3);
        const statusRes = page.responses.filter((r) => String(r.url).includes('/gutendocs/v1/status')).slice(-3);
        return `${diag || '{}'} | pollReqs=${pollReqs} polls=${JSON.stringify(pollRes)} | statusReqs=${JSON.stringify(statusReqs)} statusRes=${JSON.stringify(statusRes)} | inflightWpJson=${JSON.stringify([...inflightWpJson.values()])} | pageErrors=${JSON.stringify(page.pageErrors)} | consoleErrors=${JSON.stringify(page.consoleErrors)} | recentResponses=${JSON.stringify(page.responses.slice(-8))}`;
      },
    });
  }

  async function waitForEditorReady(timeoutMs = 60_000) {
    await waitFor(
      'Gutenberg editor ready',
      `typeof window.wp !== 'undefined'
        && typeof window.wp.data !== 'undefined'
        && typeof window.wp.blocks !== 'undefined'
        && window.wp.data.select('core/editor')?.getCurrentPost()?.id > 0
        && window.wp.data.select('core/block-editor')?.getBlocks()?.length >= 0`,
      timeoutMs,
    );
    await waitFor(
      'editor hydration settled',
      `typeof window.gutendocsEditorSync !== 'undefined'`,
      15_000,
    );
  }

  async function setOffline(offline) {
    await page.send('Network.emulateNetworkConditions', {
      offline: Boolean(offline),
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  }

  return {
    raw: page,
    sessionId: page.sessionId,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    requests: page.requests,
    responses: page.responses,
    blockedLoopbackRequests: page.blockedLoopbackRequests,
    evaluate: (expression) => page.evaluate(expression),
    navigate: (url) => page.goto(url),
    waitFor,
    waitForRestIdle,
    waitForEditorReady,
    setOffline,
    close: () => {
      for (const off of unsubs.splice(0)) off();
      return page.close();
    },
  };
}

export async function createGd29Context(cdp, { blockLoopback = false } = {}) {
  const ctx = await createBrowserContext(cdp, { blockLoopback });
  return {
    raw: ctx,
    async newPage() {
      return wrapGd29Page(await ctx.newPage());
    },
    close: () => ctx.close(),
  };
}

export function createGd29TestProject() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-e2e-'));
  writeFileSync(
    path.join(dir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'GD-29 Browser Docs',
        wordpress: 'latest',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
  mkdirSync(path.join(dir, 'blocks', 'local-badge'), { recursive: true });

  // Project-local PHP-free lightweight block for GD-20 verification
  writeFileSync(
    path.join(dir, 'blocks', 'local-badge', 'block.json'),
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/local-badge',
        title: 'Local Badge',
        category: 'design',
        editorScript: 'file:./editor.js',
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'blocks', 'local-badge', 'editor.js'),
    `(function(){ wp.blocks.registerBlockType('demo/local-badge', { edit: function(){ return wp.element.createElement('div', null, 'Local Badge'); }, save: function(){ return wp.element.createElement('div', null, 'Local Badge'); } }); })();\n`,
    'utf8',
  );

  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'hero.png'), TINY_PNG_A);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'journey-hero.png'), TINY_PNG_A);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'journey-inline.png'), TINY_PNG_B);
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'two-tabs-inline.png'), TINY_PNG_B);

  // Scenario 1: first open (pages/index, posts/hello-post, guides/setup); also parent for dirty-core
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Initial Home',
      'order: 1',
      'featuredImage: ./assets/hero.png',
      '---',
      '',
      'Initial home paragraph.',
      '',
      '![Hero](./assets/hero.png)',
      '',
      ':::note[Initial Note]',
      'Initial callout content.',
      ':::',
      '',
      '## Untouched Preserved Section',
      '',
      'This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'posts', 'hello-post.md'),
    '---\ntitle: Initial Post\n---\n\nInitial post body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'guides', 'setup.md'),
    '---\ntitle: Initial Guide\n---\n\nInitial guide body.\n',
    'utf8',
  );

  // Scenario 2: continuous writer -> agent -> writer -> built HTML journey
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'journey.md'),
    [
      '---',
      'title: Journey Home',
      'order: 5',
      'featuredImage: ./assets/journey-hero.png',
      'seo:',
      '  title: Journey SEO Title',
      '---',
      '',
      'Loaded directly from disk for journey.',
      '',
      '![Journey Inline](./assets/journey-inline.png)',
      '',
      ':::tip[Journey Tip]',
      'Initial journey callout content.',
      ':::',
      '',
      '## Untouched Preserved Section',
      '',
      'This **untouched** paragraph with `inline code` must survive visual saves and external edits byte-for-byte.',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 3: two tabs conflict + bound overwrite
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'two-tabs.md'),
    [
      '---',
      'title: Two Tabs Initial',
      '---',
      '',
      'Two tabs baseline body.',
      '',
      '![Two Tabs Inline](./assets/two-tabs-inline.png)',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 4: autosaves (draft + published)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'autosave-draft.md'),
    '---\ntitle: Autosave Draft Page\nstatus: draft\n---\n\nInitial draft body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'autosave-pub.md'),
    '---\ntitle: Autosave Published Page\n---\n\nInitial published autosave body.\n',
    'utf8',
  );

  // Scenario 5: malformed Markdown recovery
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'malformed.md'),
    '---\ntitle: Malformed Target\n---\n\nValid baseline before syntax break.\n',
    'utf8',
  );

  // Scenario 6: external delete + locked rescue + recreate guard
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'delete-me.md'),
    '---\ntitle: Delete Target\n---\n\nWill be deleted externally.\n',
    'utf8',
  );

  // Scenario 7: core dirty fields (title, blocks, status, order, parent, slug)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'dirty-core.md'),
    [
      '---',
      'title: Dirty Core Page',
      'order: 2',
      'featuredImage: ./assets/hero.png',
      'seo:',
      '  title: Initial Dirty SEO',
      '---',
      '',
      'Dirty core baseline body.',
      '',
      ':::note[Dirty Note]',
      'Initial dirty callout.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 8: sidebar dirty fields + Document Path move + canvas iframe IME
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'dirty-sidebar.md'),
    [
      '---',
      'title: Dirty Sidebar Page',
      'order: 3',
      'featuredImage: ./assets/hero.png',
      'seo:',
      '  title: Initial Sidebar SEO',
      '---',
      '',
      'Dirty sidebar baseline body.',
      '',
      ':::note[Sidebar Note]',
      'Initial sidebar callout.',
      ':::',
      '',
    ].join('\n'),
    'utf8',
  );

  // Scenario 9: standalone external move + locked rescue
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'move-me.md'),
    '---\ntitle: Move Target\n---\n\nWill be moved externally.\n',
    'utf8',
  );

  // Scenario 10: offline disconnect recovery
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'offline-page.md'),
    '---\ntitle: Offline Target\n---\n\nOffline disconnect baseline body.\n',
    'utf8',
  );

  // Scenario 11: admin lists move source (disjoint from Scenario 9)
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'admin-list-move-src.md'),
    '---\ntitle: Admin Move Target\n---\n\nAdmin list move fixture.\n',
    'utf8',
  );

  // Scenario 13: network browser clean refresh + conflict 409
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'net-sync.md'),
    '---\ntitle: Network Sync Target\n---\n\nNetwork sync baseline body.\n',
    'utf8',
  );

  // Scenario 14: network browser external delete + locked rescue
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'net-delete.md'),
    '---\ntitle: Network Delete Target\n---\n\nWill be deleted on network test.\n',
    'utf8',
  );

  return dir;
}

export async function startGd29Harness(stageLabel = 'shared fixture ready') {
  assert.ok(CHROME_BINARY, 'Chromium binary is required for GD-29 browser verification');
  const projectDir = createGd29TestProject();
  let session = null;
  let gateway = null;
  let browser = null;
  let sharedLocalCtx = null;

  try {
    const config = loadConfig(projectDir);
    session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
    gateway = await startEditGateway({ session, host: '0.0.0.0', port: 0 });
    assert.ok(gateway.networkOrigin, 'Expected reachable networkOrigin');
    browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd29-chrome-' });
    sharedLocalCtx = await createGd29Context(browser.cdp, { blockLoopback: false });
    await authenticateBrowserContext(sharedLocalCtx.raw, gateway.issueLaunchUrl(gateway.localOrigin));
    const privatePlaygroundRe = new RegExp(`127\\.0\\.0\\.1:${session.playgroundPort}(?:/|$)`);
    console.log(`[GD-29 stage] ${stageLabel}: edit session, gateway, and Chromium`);

    return {
      projectDir,
      session,
      gateway,
      browser,
      sharedLocalCtx,
      privatePlaygroundRe,
      async stop() {
        if (sharedLocalCtx) await sharedLocalCtx.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
        if (gateway) await gateway.stop().catch(() => {});
        if (session) await session.stop().catch(() => {});
        rmSync(projectDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (sharedLocalCtx) await sharedLocalCtx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (gateway) await gateway.stop().catch(() => {});
    if (session) await session.stop().catch(() => {});
    rmSync(projectDir, { recursive: true, force: true });
    throw err;
  }
}

export function buildIsolatedJourneyProject(sourceProjectDir, journeyMdPath) {
  const buildDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd29-build-'));
  cpSync(path.join(sourceProjectDir, 'gutendocs.json'), path.join(buildDir, 'gutendocs.json'));
  cpSync(path.join(sourceProjectDir, 'blocks'), path.join(buildDir, 'blocks'), { recursive: true });
  mkdirSync(path.join(buildDir, 'docs', 'pages'), { recursive: true });
  cpSync(
    path.join(sourceProjectDir, 'docs', 'pages', 'assets'),
    path.join(buildDir, 'docs', 'pages', 'assets'),
    { recursive: true },
  );
  writeFileSync(
    path.join(buildDir, 'docs', 'pages', 'index.md'),
    '---\ntitle: Home\n---\n\nHome.\n',
    'utf8',
  );
  cpSync(journeyMdPath, path.join(buildDir, 'docs', 'pages', 'journey.md'));
  return buildDir;
}

export function listFilesRecursive(dir, prefix = '', acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    const lst = lstatSync(full);
    if (lst.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (lst.isFile()) acc.push(rel);
  }
  return acc;
}

export async function queryBuiltPagefind(distDir, query, mountPrefix = '/') {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(new RegExp(`^${mountPrefix}`), '');
    const full = path.join(distDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}${mountPrefix}`;
  const savedHas = {
    location: Object.prototype.hasOwnProperty.call(globalThis, 'location'),
    window: Object.prototype.hasOwnProperty.call(globalThis, 'window'),
    document: Object.prototype.hasOwnProperty.call(globalThis, 'document'),
    fetch: Object.prototype.hasOwnProperty.call(globalThis, 'fetch'),
  };
  const savedVals = {
    location: globalThis.location,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  try {
    globalThis.location = { origin: `http://127.0.0.1:${server.address().port}`, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = { currentScript: null, querySelector: () => ({ getAttribute: () => 'en' }) };
    globalThis.fetch = (u, opts) => savedVals.fetch(new URL(u, base).href, opts);
    const pf = await import(
      `${pathToFileURL(path.join(distDir, 'pagefind', 'pagefind.js')).href}?q=${Date.now()}-${Math.random()}`
    );
    await pf.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pf.init();
    const res = await pf.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pf.destroy?.();
    return items;
  } finally {
    for (const k of ['location', 'window', 'document', 'fetch']) {
      if (savedHas[k]) globalThis[k] = savedVals[k];
      else delete globalThis[k];
    }
    await new Promise((resolve) => server.close(resolve));
  }
}
