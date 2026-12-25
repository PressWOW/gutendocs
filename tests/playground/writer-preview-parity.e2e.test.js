// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { discoverBlocks } from '../../src/blocks/index.js';
import { findElements, getAttr, hasClass } from '../../src/build/html-utils.js';
import { runBuild } from '../../src/build/index.js';
import { runCli } from '../../src/cli/index.js';
import { runPreviewCommand } from '../../src/cli/commands/preview.js';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH } from '../../src/deploy/index.js';
import {
  DocumentStore,
  loadContentAdapter,
  startEditGateway,
} from '../../src/playground/index.js';
import { createWriterPreview } from '../../src/playground/writer-preview.js';

const PREVIEW_BASE = '/_gutendocs/preview';

function createBufferStream() {
  let out = '';
  return {
    write(chunk) { out += String(chunk); },
    toString() { return out; },
  };
}

function createAnimatedGifBuffer() {
  return Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00,
    0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b,
  ]);
}

function snapshotFilesAndMtimes(rootDir, baseDir = rootDir, out = {}) {
  if (!existsSync(baseDir)) return out;
  for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(baseDir, entry.name);
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    const st = lstatSync(full);
    if (st.isDirectory()) {
      out[rel] = 'dir';
      snapshotFilesAndMtimes(rootDir, full, out);
    } else if (st.isFile()) {
      const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
      out[rel] = `file:${hash}:${st.mtimeMs}`;
    }
  }
  return out;
}

function normalizeWpPostDateAttr(html) {
  return html.replace(
    /(<div[^>]*\bwp-block-post-date\b[^>]*>\s*<time datetime=")\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}(")/g,
    '$1<WP_IMPORT_TIME>$2',
  );
}

function listTreeFiles(dir, prefix = '', acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listTreeFiles(full, rel, acc);
    else if (entry.isFile()) acc.push(rel);
  }
  return acc.sort();
}

async function queryPagefind(siteDir, query, mountPrefix = '/') {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(new RegExp(`^${mountPrefix}`), '');
    const full = path.join(siteDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}${mountPrefix}`;
  const prev = {
    location: globalThis.location,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = { currentScript: null, querySelector: () => ({ getAttribute: () => 'en' }) };
    globalThis.fetch = (u, opts) => prev.fetch(new URL(u, base).href, opts);
    const pf = await import(`${pathToFileURL(path.join(siteDir, 'pagefind', 'pagefind.js')).href}?q=${Date.now()}-${Math.random()}`);
    await pf.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pf.init();
    const res = await pf.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pf.destroy?.();
    return items;
  } finally {
    Object.assign(globalThis, prev);
    await new Promise((resolve) => server.close(resolve));
  }
}

async function queryGatewayPagefind({ origin, sitePathPrefix, cookie, query }) {
  const base = `${origin}${sitePathPrefix}`;
  const entryUrl = `${base}pagefind/pagefind.js`;
  const entryRes = await fetch(entryUrl, { headers: { Cookie: cookie } });
  assert.equal(entryRes.status, 200, `Expected 200 for ${entryUrl}`);
  assert.match(entryRes.headers.get('content-type') || '', /javascript/i, `Expected JS MIME for ${entryUrl}`);
  const entryBytes = await entryRes.text();

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'gd38-pf-gw-'));
  const entryFile = path.join(tempDir, 'pagefind.mjs');
  writeFileSync(entryFile, entryBytes, 'utf8');

  const fetched = [];
  const prev = {
    location: globalThis.location,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = { currentScript: null, querySelector: () => ({ getAttribute: () => 'en' }) };
    globalThis.fetch = async (u, opts = {}) => {
      const targetUrl = new URL(u, base).href;
      const headers = new Headers(opts?.headers || {});
      headers.set('Cookie', cookie);
      const res = await prev.fetch(targetUrl, { ...opts, headers });
      fetched.push({
        url: targetUrl,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
      });
      return res;
    };
    const pf = await import(`${pathToFileURL(entryFile).href}?q=${Date.now()}-${Math.random()}`);
    await pf.options({ basePath: `${sitePathPrefix}pagefind/`, baseUrl: sitePathPrefix });
    await pf.init();
    const res = await pf.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pf.destroy?.();

    const expectedPrefix = `${origin}${sitePathPrefix}pagefind/`;
    assert.ok(fetched.length > 0, `Expected gateway Pagefind asset fetches under ${expectedPrefix}`);
    for (const req of fetched) {
      assert.equal(req.status, 200, `Expected 200 for gateway Pagefind asset ${req.url}`);
      assert.ok(req.url.startsWith(expectedPrefix), `Unexpected Pagefind fetch outside prefix: ${req.url}`);
    }
    const fetchedUrls = JSON.stringify(fetched.map((r) => r.url));
    assert.ok(fetched.some((r) => new URL(r.url).pathname.endsWith('/pagefind-entry.json')), `Expected pagefind-entry.json fetch via gateway (got ${fetchedUrls})`);
    assert.ok(fetched.some((r) => /wasm/i.test(new URL(r.url).pathname) || /wasm/i.test(r.contentType)), `Expected WASM fetch via gateway (got ${fetchedUrls})`);
    assert.ok(fetched.some((r) => /\.pf_/i.test(new URL(r.url).pathname)), `Expected .pf_* bundle fetch via gateway (got ${fetchedUrls})`);
    return { items, fetched };
  } finally {
    Object.assign(globalThis, prev);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function createRichFixture(dir, { siteUrl = null, withDeploy = false } = {}) {
  mkdirSync(path.join(dir, 'docs', 'pages', 'assets'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
  mkdirSync(path.join(dir, 'blocks', 'local-note'), { recursive: true });

  const cfg = {
    version: 1,
    title: 'Parity Preview Docs',
    ...(siteUrl ? { siteUrl } : {}),
    postTypes: {
      guides: { type: 'guide', label: 'Guides', hierarchical: true },
    },
    ...(withDeploy ? { deploy: { default: { plugin: 'folder', options: { path: '../deploy-out' } } } } : {}),
  };
  writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify(cfg, null, 2), 'utf8');

  writeFileSync(
    path.join(dir, 'blocks', 'local-note', 'block.json'),
    JSON.stringify({
      apiVersion: 3,
      name: 'demo/local-note',
      title: 'Local Note',
      category: 'design',
      attributes: { title: { type: 'string', default: '' } },
      editorScript: 'file:./editor.js',
    }, null, 2),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'blocks', 'local-note', 'gutendocs.json'),
    JSON.stringify({
      version: 1,
      directive: 'localnote',
      render: {
        tag: 'div',
        className: 'demo-local-note',
      },
    }, null, 2),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'blocks', 'local-note', 'editor.js'),
    '(function(){ wp.blocks.registerBlockType("demo/local-note", { edit: function(){ return null; }, save: function(){ return wp.element.createElement(wp.blockEditor.InnerBlocks.Content); } }); })();\n',
    'utf8',
  );

  await sharp({ create: { width: 1800, height: 1000, channels: 3, background: { r: 20, g: 80, b: 160 } } })
    .png()
    .toFile(path.join(dir, 'docs', 'pages', 'assets', 'hero.png'));
  await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 160, g: 60, b: 40 } } })
    .png()
    .toFile(path.join(dir, 'docs', 'pages', 'assets', 'thumb.png'));
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'assets', 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>',
  );
  writeFileSync(path.join(dir, 'docs', 'pages', 'assets', 'anim.gif'), createAnimatedGifBuffer());

  writeFileSync(
    path.join(dir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Overview',
      'order: 1',
      '---',
      '',
      'Unique parity home token: parity-home-alpha-101.',
      '',
      ':::note[Requirements]',
      'Callout parity token: parity-callout-202.',
      ':::',
      '',
      ':::localnote',
      'Declarative directive token: parity-directive-303.',
      ':::',
      '',
      '::::tabs',
      ':::tab {"label":"npm","key":"pkg"}',
      '```sh title="build.sh"',
      'gutendocs build',
      '```',
      ':::',
      '::::',
      '',
      '::::cards',
      ':::card {"title":"Guide Card","href":"guide.md"}',
      'Open the guide.',
      ':::',
      '::::',
      '',
      '::::steps',
      '1. Install dependencies.',
      '::::',
      '',
      ':::since {"version":"v1.2"}',
      ':::',
      '',
      '![Hero](assets/hero.png)',
      '![Thumb](assets/thumb.png)',
      '![Icon](assets/icon.svg)',
      '![Anim](assets/anim.gif)',
      '',
      'Read the [Setup Guide](guide.md).',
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
      'Guide parity token: parity-guide-404.',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'pages', 'draft-notes.md'),
    '---\ntitle: Secret Draft\nstatus: draft\norder: 3\n---\n\nHidden draft token: parity-secret-draft-999.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'posts', 'notes.md'),
    '---\ntitle: Release Notes\n---\n\nRelease notes parity body.\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'docs', 'guides', 'quickstart.md'),
    '---\ntitle: Quickstart\n---\n\nQuickstart parity body.\n',
    'utf8',
  );
}

async function createRealStore(config) {
  const contentAdapter = await loadContentAdapter();
  const blocks = discoverBlocks({ blocks: config.paths.blocks });
  const store = new DocumentStore({
    config,
    contentAdapter,
    includeDrafts: true,
    readOnly: false,
    parseOptions: { directives: blocks.directives, fencedCode: blocks.fencedCode },
  });
  store.initialize();
  return store;
}

async function authenticateGw(gw) {
  const { token } = gw.issueLaunchUrl(gw.localOrigin);
  const res = await fetch(`${gw.localOrigin}/_gutendocs/session`, {
    method: 'POST',
    headers: { Origin: gw.localOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(res.status, 200);
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
}

async function waitForBuildTerminal(writerPreview, target, timeoutMs = 90_000) {
  const start = await writerPreview.build(target);
  if (start.state !== 'building') return start;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cur = await writerPreview.status(target);
    if (cur.state !== 'building') return cur;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for writer preview build for ${target.key}`);
}

function createMockLoginUpstream() {
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.searchParams.get('gutendocs_internal_login') === '1') {
      res.setHeader('Set-Cookie', 'wordpress_logged_in_parity=1; Path=/; HttpOnly');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, editUrl: '/wp-admin/post.php?post=100001&action=edit' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

async function runParityCase(siteUrl) {
  const isSubpath = siteUrl.endsWith('/docs/');
  const workRoot = mkdtempSync(path.join(os.tmpdir(), isSubpath ? 'gd38-parity-sub-' : 'gd38-parity-root-'));
  const caseDir = path.join(workRoot, 'project');
  const deployOut = path.join(workRoot, 'deploy-out');
  const upstream = createMockLoginUpstream();
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

  let wp = null;
  let gw = null;
  try {
    mkdirSync(caseDir, { recursive: true });
    await createRichFixture(caseDir, { siteUrl, withDeploy: true });
    const cfg = JSON.parse(readFileSync(path.join(caseDir, 'gutendocs.json'), 'utf8'));
    cfg.deploy.default.options.path = deployOut;
    writeFileSync(path.join(caseDir, 'gutendocs.json'), JSON.stringify(cfg, null, 2), 'utf8');

        const config = loadConfig(caseDir);
        const cleanSummary = await runBuild({ config, includeDrafts: false, stdout: null, stderr: null });
        const distBefore = snapshotFilesAndMtimes(path.join(caseDir, 'dist'));
        const manifestBefore = snapshotFilesAndMtimes(path.join(caseDir, '.gutendocs'));

        const store = await createRealStore(config);
        wp = createWriterPreview({
          config,
          session: { store, wordpressVersion: cleanSummary.wordpressVersion },
        });
        gw = await startEditGateway({
          session: {
            mode: 'edit',
            loginSecret: 'parity-login',
            proxySecret: 'parity-proxy',
            playgroundPort: upstream.address().port,
            playgroundOrigin: `http://127.0.0.1:${upstream.address().port}`,
            homePostId: 100001,
          },
          writerPreview: wp,
          host: '127.0.0.1',
          port: 0,
        });
        const cookie = await authenticateGw(gw);
        const homeTarget = { key: 'pages/index', sourceGeneration: store.byKey.get('pages/index').sourceGeneration };
        const guideGen = store.byKey.get('pages/guide').sourceGeneration;
        const draftTarget = { key: 'pages/draft-notes', sourceGeneration: store.byKey.get('pages/draft-notes').sourceGeneration };

        // 1. Published preview matches clean runBuild() file-by-file, byte-by-byte, and contains expected features
        const sitePrefix = isSubpath ? '/docs/' : '/';
        const pubStatus = await waitForBuildTerminal(wp, homeTarget);
        assert.equal(pubStatus.state, 'current', JSON.stringify(pubStatus));
        assert.equal(pubStatus.url, `${PREVIEW_BASE}/site/published/${pubStatus.revision}${sitePrefix}`);
        const lease = wp.acquire('published', pubStatus.revision);
        assert.ok(lease);
        try {
          const cleanFiles = listTreeFiles(path.join(caseDir, 'dist'));
          const previewFiles = listTreeFiles(lease.root);
          assert.deepEqual(previewFiles, cleanFiles);
          assert.ok(previewFiles.includes('sitemap.xml'), 'Expected sitemap.xml');
          assert.ok(previewFiles.includes('robots.txt'), 'Expected robots.txt');
          assert.ok(previewFiles.includes('old-guide/index.html'), 'Expected alias redirect stub');
          assert.ok(previewFiles.includes('posts/notes/index.html'), 'Expected custom post type route posts/notes/index.html');
          assert.ok(previewFiles.includes('guides/quickstart/index.html'), 'Expected custom post type route guides/quickstart/index.html');

          for (const rel of cleanFiles) {
            if (rel.startsWith('pagefind/')) continue;
            const cleanBuf = readFileSync(path.join(caseDir, 'dist', rel));
            const previewBuf = readFileSync(path.join(lease.root, rel));
            if (rel.endsWith('.html')) {
              const cleanText = cleanBuf.toString('utf8');
              const previewText = previewBuf.toString('utf8');
              assert.equal(
                normalizeWpPostDateAttr(previewText),
                normalizeWpPostDateAttr(cleanText),
                `HTML mismatch for ${rel} (${siteUrl})`,
              );
              assert.doesNotMatch(previewText, /\/_gutendocs\/preview\/client\.js|parity-secret-draft-999/);
            } else {
              assert.deepEqual(previewBuf, cleanBuf, `Byte mismatch for ${rel} (${siteUrl})`);
            }
          }

          const homeHtml = readFileSync(path.join(lease.root, 'index.html'), 'utf8');
          const homeAst = parse5.parse(homeHtml);
          assert.match(homeHtml, /data-gutendocs="sidebar"[\s\S]*?<a\b[^>]*href=/);
          assert.match(homeHtml, /data-gutendocs="prev-next"[\s\S]*?<a\b[^>]*href=/);
          const callouts = findElements(homeAst, (n) => hasClass(n, 'wp-block-gutendocs-callout'));
          assert.ok(
            callouts.some((el) => getAttr(el, 'role') === 'note' && parse5.serialize(el).includes('parity-callout-202')),
            'callout must render with role="note" and parity-callout-202',
          );
          assert.match(homeHtml, /wp-block-demo-local-note[\s\S]*?parity-directive-303/);
          assert.match(homeHtml, /wp-block-gutendocs-tabs/);
          assert.match(homeHtml, /wp-block-gutendocs-code[\s\S]*?build\.sh/);
          assert.match(homeHtml, /wp-block-gutendocs-cards[\s\S]*?Guide Card/);
          assert.match(homeHtml, /wp-block-gutendocs-steps[\s\S]*?Install dependencies\./);
          assert.match(homeHtml, /wp-block-gutendocs-since[\s\S]*?v1\.2/);
          assert.match(homeHtml, /srcset=/);
          assert.match(homeHtml, /href="guide\/"/);

          const guideDiskHtml = readFileSync(path.join(lease.root, 'guide', 'index.html'), 'utf8');
          assert.match(guideDiskHtml, /data-gutendocs="toc"[\s\S]*?<a\b[^>]*href="#install"/);
          assert.match(guideDiskHtml, /id="install"/);

          const cleanHit = await queryPagefind(path.join(caseDir, 'dist'), 'parity-directive-303', sitePrefix);
          const { items: prevHit } = await queryGatewayPagefind({
            origin: gw.localOrigin,
            sitePathPrefix: pubStatus.url,
            cookie,
            query: 'parity-directive-303',
          });
          const cleanDraft = await queryPagefind(path.join(caseDir, 'dist'), 'parity-secret-draft-999', sitePrefix);
          const { items: prevDraft } = await queryGatewayPagefind({
            origin: gw.localOrigin,
            sitePathPrefix: pubStatus.url,
            cookie,
            query: 'parity-secret-draft-999',
          });
          assert.ok(cleanHit.length > 0, 'Expected non-empty clean Pagefind hits for parity-directive-303');
          assert.ok(prevHit.length > 0, 'Expected non-empty gateway preview Pagefind hits for parity-directive-303');
          assert.ok(prevHit.every((i) => i.url.startsWith(pubStatus.url)), `Expected preview hit URLs under ${pubStatus.url}`);
          assert.deepEqual(
            prevHit.map((i) => i.url.slice(pubStatus.url.length)),
            cleanHit.map((i) => i.url.slice(sitePrefix.length)),
          );
          assert.equal(cleanDraft.length, 0);
          assert.equal(prevDraft.length, 0);
        } finally {
          lease.release();
        }

        // 2. HTTP-served canonical HTML injects exact key/generation/scope/revision attributes immediately before </body>
        const guideRes = await fetch(`${gw.localOrigin}${pubStatus.url}guide/`, {
          headers: { Cookie: cookie },
        });
        assert.equal(guideRes.status, 200);
        const guideBody = await guideRes.text();
        const guideHead = await fetch(`${gw.localOrigin}${pubStatus.url}guide/`, {
          method: 'HEAD',
          headers: { Cookie: cookie },
        });
        assert.equal(Number(guideHead.headers.get('content-length')), Buffer.byteLength(guideBody));
        const exactTag = `<script defer src="/_gutendocs/preview/client.js" data-gutendocs-preview-mode="site" data-gutendocs-preview-key="pages/guide" data-gutendocs-preview-generation="${guideGen}" data-gutendocs-preview-scope="published" data-gutendocs-preview-revision="${pubStatus.revision}"></script>`;
        assert.equal(guideBody.split(exactTag).length - 1, 1, 'Expected exact single preview script tag for pages/guide');
        const closeBodyIdx = guideBody.toLowerCase().lastIndexOf('</body>');
        assert.ok(closeBodyIdx > exactTag.length, 'Expected closing </body> after injected script tag');
        assert.equal(guideBody.slice(closeBodyIdx - exactTag.length, closeBodyIdx), exactTag);
        assert.equal(
          guideBody.replace(exactTag, ''),
          readFileSync(path.join(caseDir, 'dist', 'guide', 'index.html'), 'utf8'),
        );

        // Alias redirect stub served verbatim over HTTP without client.js tag
        const aliasRes = await fetch(`${gw.localOrigin}${pubStatus.url}old-guide/`, {
          headers: { Cookie: cookie },
        });
        assert.equal(aliasRes.status, 200);
        const aliasBody = await aliasRes.text();
        assert.doesNotMatch(aliasBody, /\/_gutendocs\/preview\/client\.js/);
        assert.equal(aliasBody, readFileSync(path.join(caseDir, 'dist', 'old-guide', 'index.html'), 'utf8'));

        // 3. Draft preview isolated in draft scope (HTML + Pagefind + cross-scope 410 + untouched dist/manifest)
        const draftStatus = await waitForBuildTerminal(wp, draftTarget);
        assert.equal(draftStatus.state, 'current');
        assert.equal(draftStatus.scope, 'draft');
        const draftSitePrefix = `${PREVIEW_BASE}/site/draft/${draftStatus.revision}${sitePrefix}`;
        assert.equal(draftStatus.url, `${draftSitePrefix}draft-notes/`);
        const draftHttp = await fetch(`${gw.localOrigin}${draftStatus.url}`, { headers: { Cookie: cookie } });
        assert.equal(draftHttp.status, 200);
        const draftHtml = await draftHttp.text();
        assert.match(draftHtml, /data-gutendocs-preview-scope="draft"/);
        assert.match(draftHtml, /parity-secret-draft-999/);
        const crossScopeRes = await fetch(
          `${gw.localOrigin}${PREVIEW_BASE}/site/published/${draftStatus.revision}${sitePrefix}`,
          { headers: { Cookie: cookie } },
        );
        assert.equal(crossScopeRes.status, 410);
        const { items: draftSearch } = await queryGatewayPagefind({
          origin: gw.localOrigin,
          sitePathPrefix: draftSitePrefix,
          cookie,
          query: 'parity-secret-draft-999',
        });
        assert.equal(draftSearch.length, 1);
        assert.ok(draftSearch[0].url.startsWith(draftSitePrefix), `Expected draft hit under ${draftSitePrefix}, got ${draftSearch[0].url}`);
        assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, 'dist')), distBefore);
        assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, '.gutendocs')), manifestBefore);

        // 4. Transitioning a published page to draft revokes published revision across HTML and Pagefind bundle
        // Verify pagefind.js is 200 before revocation; external disk edits are picked up after the 1 s background scan TTL.
        const preRevokePf = await fetch(`${gw.localOrigin}${pubStatus.url}pagefind/pagefind.js`, {
          headers: { Cookie: cookie },
        });
        assert.equal(preRevokePf.status, 200, 'Expected pagefind.js 200 before revocation');

        const guidePath = path.join(caseDir, 'docs', 'pages', 'guide.md');
        const originalGuide = readFileSync(guidePath, 'utf8');
        writeFileSync(guidePath, originalGuide.replace('order: 2', 'order: 2\nstatus: draft'), 'utf8');
        await new Promise((r) => setTimeout(r, 1050));
        for (const revokedUrl of [
          `${gw.localOrigin}${pubStatus.url}guide/`,
          `${gw.localOrigin}${pubStatus.url}`,
          `${gw.localOrigin}${pubStatus.url}pagefind/pagefind.js`,
        ]) {
          const revokedRes = await fetch(revokedUrl, { headers: { Cookie: cookie } });
          assert.equal(revokedRes.status, 410, `Expected 410 for revoked resource ${revokedUrl}`);
          const revokedBody = await revokedRes.text();
          assert.doesNotMatch(revokedBody, /parity-guide-404|parity-home-alpha-101|pagefind-entry\.json/);
        }
        const postRevokeStatus = await wp.status(homeTarget);
        assert.notEqual(postRevokeStatus.state, 'current', 'Published home status must not remain current after revocation');
        writeFileSync(guidePath, originalGuide, 'utf8');

        // 5. CLI regression: gutendocs build, preview --no-open, deploy --skip-build exclude drafts
        const buildStderr = createBufferStream();
        assert.equal(
          await runCli(['build'], { cwd: caseDir, stdout: createBufferStream(), stderr: buildStderr }),
          0,
          `gutendocs build failed:\n${buildStderr.toString()}`,
        );
        assert.equal(existsSync(path.join(caseDir, 'dist', 'guide', 'index.html')), true);
        assert.equal(existsSync(path.join(caseDir, 'dist', 'draft-notes', 'index.html')), false);
        const prevSession = await runPreviewCommand({
          args: ['--host', '127.0.0.1', '--no-open'],
          cwd: caseDir,
          stdout: createBufferStream(),
          stderr: createBufferStream(),
          waitForSignal: false,
        });
        try {
          const checkHome = await fetch(`http://127.0.0.1:${prevSession.preview.port}${isSubpath ? '/docs/' : '/'}`);
          assert.equal(checkHome.status, 200);
        } finally {
          await prevSession.stop();
        }
        const deployStderr = createBufferStream();
        assert.equal(
          await runCli(['deploy', '--skip-build'], { cwd: caseDir, stdout: createBufferStream(), stderr: deployStderr }),
          0,
          `gutendocs deploy --skip-build failed:\n${deployStderr.toString()}`,
        );
        assert.equal(existsSync(path.join(deployOut, 'index.html')), true);
        assert.equal(existsSync(path.join(deployOut, 'guide', 'index.html')), true);
        assert.equal(existsSync(path.join(deployOut, 'draft-notes', 'index.html')), false);

    await gw.stop(); gw = null;
    await wp.stop(); wp = null;
  } finally {
    if (gw) await gw.stop().catch(() => {});
    if (wp) await wp.stop().catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(workRoot, { recursive: true, force: true });
  }
}

test(
  'clean-build parity (root siteUrl), feature presence, draft/output isolation, revocation, and CLI regression',
  { timeout: 120_000 },
  () => runParityCase('https://example.com/'),
);

test(
  'clean-build parity (subpath siteUrl /docs/), feature presence, draft/output isolation, revocation, and CLI regression',
  { timeout: 120_000 },
  () => runParityCase('https://example.com/docs/'),
);

test(
  'failure injection (broken link, missing asset, invalid directive) and recovery preserves prior preview and real dist/',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd38-parity-fail-'));
    let wp = null;
    try {
      await createRichFixture(dir, { siteUrl: 'https://example.com/' });
      const config = loadConfig(dir);
      const clean = await runBuild({ config, includeDrafts: false, stdout: null, stderr: null });
      const distBefore = snapshotFilesAndMtimes(path.join(dir, 'dist'));
      const manifestPath = path.join(dir, BUILD_MANIFEST_RELATIVE_PATH);
      const manifestBefore = readFileSync(manifestPath, 'utf8');

      const store = await createRealStore(config);
      wp = createWriterPreview({
        config,
        session: { store, wordpressVersion: clean.wordpressVersion },
      });
      const target = { key: 'pages/index', sourceGeneration: store.byKey.get('pages/index').sourceGeneration };

      const r1 = await waitForBuildTerminal(wp, target);
      assert.equal(r1.state, 'current');
      const rev1 = r1.revision;

      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      const validIndex = readFileSync(indexPath, 'utf8');

      const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const leakedPaths = [
        dir,
        os.tmpdir(),
        realpathSync(os.tmpdir()),
      ].filter(Boolean);
      const leakRes = [
        ...leakedPaths.map((p) => new RegExp(escapeRe(p))),
        /gutendocs-preview-[a-z0-9-]+/i,
      ];

      for (const [label, mutated, msgRe] of [
        ['broken internal link', `${validIndex}\n[Broken](missing-guide.md)\n`, /missing-guide\.md/i],
        ['missing local asset', `${validIndex}\n![Missing](assets/missing-hero.png)\n`, /missing-hero\.png/i],
        ['invalid directive', `${validIndex}\n:::note {not-valid-json}\nBad directive.\n:::\n`, /json|directive|note/i],
      ]) {
        writeFileSync(indexPath, mutated, 'utf8');
        const failed = await waitForBuildTerminal(wp, target);
        assert.equal(failed.state, 'failed', label);
        assert.equal(failed.revision, rev1, `${label}: R1 must remain readable`);
        assert.ok(failed.error?.stage, `${label}: stage required`);
        assert.ok(failed.error?.code, `${label}: code required`);
        assert.match(String(failed.error?.file || ''), /index\.md/, `${label}: file required`);
        assert.ok(Number.isInteger(failed.error?.line), `${label}: integer line required`);
        assert.match(failed.error?.message || '', msgRe, `${label}: actionable error message required`);
        assert.ok(failed.error?.hint, `${label}: hint required`);
        for (const field of ['message', 'file', 'hint']) {
          const val = String(failed.error?.[field] || '');
          for (const leakRe of leakRes) {
            assert.doesNotMatch(val, leakRe, `${label}: failed.error.${field} leaked internal path (${leakRe})`);
          }
        }

        const l = wp.acquire('published', rev1);
        assert.ok(l, `${label}: R1 lease must stay readable`);
        try {
          assert.match(readFileSync(path.join(l.root, 'index.html'), 'utf8'), /parity-home-alpha-101/);
        } finally {
          l.release();
        }
      }

      // Reverting bytes without retry MUST keep sticky failed state even after the 1 s scan TTL rescans disk
      writeFileSync(indexPath, validIndex, 'utf8');
      await new Promise((r) => setTimeout(r, 1050));
      assert.equal((await wp.status(target)).state, 'failed');

      // Explicit retry after fixing succeeds cleanly on R2 and removes old Pagefind hit
      const updated = validIndex.replace('parity-home-alpha-101', 'parity-home-recovered-505');
      writeFileSync(indexPath, updated, 'utf8');
      const r2 = await waitForBuildTerminal(wp, target);
      assert.equal(r2.state, 'current');
      assert.notEqual(r2.revision, rev1);
      const lease2 = wp.acquire('published', r2.revision);
      assert.ok(lease2);
      try {
        assert.match(readFileSync(path.join(lease2.root, 'index.html'), 'utf8'), /parity-home-recovered-505/);
        const newHits = await queryPagefind(lease2.root, 'parity-home-recovered-505', '/');
        const oldHits = await queryPagefind(lease2.root, 'parity-home-alpha-101', '/');
        assert.equal(newHits.length, 1);
        assert.equal(oldHits.length, 0, 'Replaced token must disappear from Pagefind after recovery');
      } finally {
        lease2.release();
      }

      assert.deepEqual(snapshotFilesAndMtimes(path.join(dir, 'dist')), distBefore);
      assert.equal(readFileSync(manifestPath, 'utf8'), manifestBefore);
    } finally {
      if (wp) await wp.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'fresh project with absent dist/ and build-manifest.json keeps both absent across preview, failure, retry, draft, and mid-build stop()',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd38-parity-nodist-'));
    let wp = null;
    try {
      await createRichFixture(dir, { siteUrl: 'https://example.com/' });
      const config = loadConfig(dir);
      const distDir = path.join(dir, 'dist');
      const manifestPath = path.join(dir, BUILD_MANIFEST_RELATIVE_PATH);
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      const store = await createRealStore(config);
      wp = createWriterPreview({
        config,
        session: { store, wordpressVersion: 'latest' },
      });
      const homeTarget = { key: 'pages/index', sourceGeneration: store.byKey.get('pages/index').sourceGeneration };
      const draftTarget = { key: 'pages/draft-notes', sourceGeneration: store.byKey.get('pages/draft-notes').sourceGeneration };

      assert.equal((await waitForBuildTerminal(wp, homeTarget)).state, 'current');
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      const validIndex = readFileSync(indexPath, 'utf8');
      writeFileSync(indexPath, `${validIndex}\n[Broken](missing-nodist.md)\n`, 'utf8');
      assert.equal((await waitForBuildTerminal(wp, homeTarget)).state, 'failed');
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      writeFileSync(indexPath, validIndex, 'utf8');
      assert.equal((await waitForBuildTerminal(wp, homeTarget)).state, 'current');
      assert.equal((await waitForBuildTerminal(wp, draftTarget)).state, 'current');

      // Mid-build stop() cancellation leaves no dist/ or manifest
      writeFileSync(indexPath, validIndex.replace('parity-home-alpha-101', 'parity-home-cancelled-606'), 'utf8');
      const started = await wp.build(homeTarget);
      assert.equal(started.state, 'building');
      await wp.stop();
      wp = null;
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);
    } finally {
      if (wp) await wp.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
