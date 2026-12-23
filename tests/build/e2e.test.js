import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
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
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH, deploy, verifyBuildManifest } from '../../src/deploy/index.js';
import { BuildError, resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NESTED_FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'nested-docs');

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, rel, acc);
    } else if (entry.isFile()) {
      acc.push(rel);
    }
  }
  return acc.sort();
}

function createBufferStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    toString() {
      return out;
    },
  };
}

function createAnimatedGifBuffer() {
  return Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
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

async function queryBuiltPagefind(distDir, query, { mountPrefix = '/sub/docs/' } = {}) {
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
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}${mountPrefix}`;

  const prevLocation = globalThis.location;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = {
      currentScript: null,
      querySelector: () => ({ getAttribute: () => 'en' }),
    };
    globalThis.fetch = (u, opts) => origFetch(new URL(u, base).href, opts);

    const pfClient = await import(
      `${path.join(distDir, 'pagefind', 'pagefind.js')}?q=${Date.now()}-${Math.random()}`
    );
    await pfClient.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pfClient.init();
    const res = await pfClient.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pfClient.destroy?.();
    return { items, base };
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = prevLocation;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    await new Promise((resolve) => server.close(resolve));
  }
}

test(
  'end-to-end headless Playground build on nested-docs fixture + subpath links + Pagefind + GD-10 deploy --skip-build',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-nested-'));
    const projectDir = path.join(workDir, 'project');
    const deployDest = path.join(workDir, 'deployed-site');

    try {
      cpSync(NESTED_FIXTURE, projectDir, { recursive: true });
      // Add a folder deploy target to verify GD-7 build -> GD-10 deploy --skip-build interoperability
      const rawCfg = JSON.parse(readFileSync(path.join(projectDir, 'gutendocs.json'), 'utf8'));
      rawCfg.deploy = {
        default: { plugin: 'folder', options: { path: '../deployed-site' } },
      };
      writeFileSync(path.join(projectDir, 'gutendocs.json'), JSON.stringify(rawCfg, null, 2));

      const origSvgHash = sha256File(path.join(projectDir, 'docs', 'pages', 'guide', 'package.svg'));

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: projectDir, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      assert.match(stdout.toString(), /Built 2 pages, \d+ assets?, indexed 2 pages -> dist\//);

      const distDir = path.join(projectDir, 'dist');
      assert.equal(existsSync(path.join(distDir, 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guide', 'install', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);

      // Verify zero forbidden artifacts in dist/
      const emittedFiles = listFilesRecursive(distDir);
      assert.equal(emittedFiles.some((f) => f.endsWith('.md')), false, 'no .md files in dist/');
      assert.equal(emittedFiles.some((f) => /llms(?:-full)?\.txt$/i.test(f)), false, 'no llms*.txt in dist/');
      assert.equal(emittedFiles.some((f) => f.includes('.gutendocs')), false, 'no .gutendocs/ in dist/');

      // Verify docs/ original SVG untouched
      assert.equal(
        sha256File(path.join(projectDir, 'docs', 'pages', 'guide', 'package.svg')),
        origSvgHash,
      );

      // Verify relative links work under BOTH `/` and `/sub/docs/`
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const installHtml = readFileSync(path.join(distDir, 'guide', 'install', 'index.html'), 'utf8');
      assert.doesNotMatch(homeHtml, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);
      assert.doesNotMatch(installHtml, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);

      const homeAst = parse5.parse(homeHtml);
      const installAst = parse5.parse(installHtml);

      // Home links to guide/install/ (rewritten from guide/install.md)
      const homeInstallLinks = findElements(
        homeAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === 'guide/install/',
      );
      assert.ok(homeInstallLinks.length >= 1, 'home must link relatively to guide/install/');

      // Install page links back to ../../ (rewritten from ../index.md) and relative SVG asset
      const installHomeLinks = findElements(
        installAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === '../../',
      );
      assert.ok(installHomeLinks.length >= 1, 'nested page must link relatively back to ../../');

      const installImg = findElements(installAst, (n) => n.tagName === 'img')[0];
      assert.ok(installImg);
      const imgSrc = getAttr(installImg, 'src');
      assert.match(imgSrc, /^\.\.\/\.\.\/assets\/package-[a-f0-9]+\.svg$/);
      assert.equal(hasAttr(installImg, 'srcset'), false, 'SVG must pass through without raster srcset');

      // Subpath resolution verification
      for (const hostBase of ['https://docs.example.com/', 'https://example.com/sub/docs/']) {
        const resolvedInstall = new URL('guide/install/', hostBase);
        assert.equal(resolvedInstall.href, `${hostBase}guide/install/`);
        assert.equal(new URL('../../', resolvedInstall).href, hostBase);
        assert.equal(
          new URL(imgSrc, resolvedInstall).href,
          `${hostBase}${imgSrc.replace(/^\.\.\/\.\.\//, '')}`,
        );
      }

      // Pagefind markers + real WASM search queries under BOTH root `/` and nested subpath `/sub/docs/`
      assert.equal(findElements(installAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 1);
      assert.ok(findElements(installAst, (n) => hasAttr(n, 'data-pagefind-ignore')).length >= 3);

      const rootSearch = await queryBuiltPagefind(distDir, 'npm ci', { mountPrefix: '/' });
      assert.equal(rootSearch.items.length, 1);
      assert.equal(
        resolveSearchResultUrl(rootSearch.items[0].url, `${rootSearch.base}guide/install/`, '../../'),
        `${rootSearch.base}guide/install/`,
      );

      const { items, base } = await queryBuiltPagefind(distDir, 'npm ci', { mountPrefix: '/sub/docs/' });
      assert.equal(items.length, 1);
      assert.equal(
        resolveSearchResultUrl(items[0].url, `${base}guide/install/`, '../../'),
        `${base}guide/install/`,
      );

      // Verify private manifest + GD-10 deploy --skip-build interoperability
      const manifestPath = path.join(projectDir, BUILD_MANIFEST_RELATIVE_PATH);
      assert.equal(existsSync(manifestPath), true);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      assert.equal(manifest.version, 1);
      assert.equal(manifest.preview, false);
      assert.ok(manifest.wordpressVersion);

      const verified = await verifyBuildManifest({ projectRoot: projectDir, outputDir: distDir });
      assert.equal(verified.preview, false);
      assert.equal(verified.files.length, emittedFiles.length);

      const deployOut = createBufferStream();
      const deployErr = createBufferStream();
      const deployCode = await runCli(['deploy', '--skip-build'], {
        cwd: projectDir,
        stdout: deployOut,
        stderr: deployErr,
      });
      assert.equal(deployCode, 0, deployErr.toString());
      assert.equal(existsSync(path.join(deployDest, 'index.html')), true);
      assert.equal(existsSync(path.join(deployDest, 'guide', 'install', 'index.html')), true);
      assert.equal(existsSync(path.join(deployDest, 'pagefind', 'pagefind.js')), true);

      // Verify default build-before-deploy (`gutendocs deploy` without `--skip-build`) also works seamlessly
      const autoDeployOut = createBufferStream();
      const autoDeployErr = createBufferStream();
      const autoDeployCode = await runCli(['deploy'], {
        cwd: projectDir,
        stdout: autoDeployOut,
        stderr: autoDeployErr,
      });
      assert.equal(autoDeployCode, 0, autoDeployErr.toString());
      assert.match(autoDeployOut.toString(), /Built 2 pages/);
      assert.match(autoDeployOut.toString(), /Deployed target "default" \(folder\)/);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'rich end-to-end build: drafts + --include-drafts preview manifest, responsive Sharp images + untouched docs/, custom theme omitting slots, broken links, and rollback',
  { timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-rich-'));
    const projectDir = path.join(workDir, 'project');

    try {
      mkdirSync(path.join(projectDir, 'docs', 'pages', 'section'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'posts'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'guides'), { recursive: true });

      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            title: 'Rich Build Docs',
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
            deploy: {
              default: { plugin: 'folder', options: { path: '../out-deploy' } },
            },
          },
          null,
          2,
        ),
      );

      // Create large raster (1800x1000), small raster (300x200), SVG, and animated GIF under docs/
      const largePngPath = path.join(projectDir, 'docs', 'pages', 'hero.png');
      const smallPngPath = path.join(projectDir, 'docs', 'pages', 'thumb.png');
      const svgPath = path.join(projectDir, 'docs', 'pages', 'icon.svg');
      const gifPath = path.join(projectDir, 'docs', 'pages', 'anim.gif');

      await sharp({
        create: { width: 1800, height: 1000, channels: 3, background: { r: 25, g: 90, b: 180 } },
      })
        .png()
        .toFile(largePngPath);

      await sharp({
        create: { width: 300, height: 200, channels: 3, background: { r: 180, g: 60, b: 40 } },
      })
        .png()
        .toFile(smallPngPath);

      writeFileSync(
        svgPath,
        '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20"/></svg>',
      );
      writeFileSync(gifPath, createAnimatedGifBuffer());

      const origHashes = {
        large: sha256File(largePngPath),
        small: sha256File(smallPngPath),
        svg: sha256File(svgPath),
        gif: sha256File(gifPath),
      };

      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Overview',
          'order: 1',
          '---',
          '',
          'Unique home phrase: aurora-photon-9000.',
          '',
          ':::note[Requirements]',
          'Callout searchable token: nebula-callout-77.',
          ':::',
          '',
          '::::tabs',
          ':::tab {"label":"npm","key":"pkg"}',
          '```ts title="setup.ts"',
          'export const ready = true;',
          '```',
          ':::',
          ':::tab {"label":"pnpm","key":"pkg"}',
          'Run `pnpm install`.',
          ':::',
          '::::',
          '',
          '::::cards',
          ':::card {"title":"Child Card","href":"section/child.md"}',
          'Jump to the promoted child page.',
          ':::',
          '::::',
          '',
          '![Hero](hero.png)',
          '',
          '![Thumb](thumb.png)',
          '',
          '![Icon](icon.svg)',
          '',
          '![Animation](anim.gif)',
          '',
          '[External Link](https://example.org/handbook)',
          '',
          '[Promoted Child](section/child.md)',
        ].join('\n'),
      );

      // Hidden draft parent + published child explicitly referencing that draft parent
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'section', 'index.md'),
        '---\ntitle: Draft Section Parent\nstatus: draft\norder: 2\n---\n\nSecret draft parent content.\n',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'section', 'child.md'),
        '---\ntitle: Published Child\nparent: section/index\norder: 3\n---\n\n## Setup\n\nChild content.\n\n## Setup\n\nDuplicate heading.\n',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'posts', 'changelog.md'),
        '---\ntitle: Changelog\n---\n\nInitial launch notes.\n',
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'guides', 'quickstart.md'),
        '---\ntitle: Quickstart\n---\n\nStep one guide.\n',
      );

      // 1. Standard build (excludes draft parent, promotes published child, generates responsive images)
      const config = loadConfig(projectDir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assert.equal(summary.renderedPages, 4);
      assert.equal(summary.preview, false);

      const distDir = config.paths.output;
      assert.equal(existsSync(path.join(distDir, 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'section', 'child', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'section', 'index.html')), false, 'draft parent must be excluded');
      assert.equal(existsSync(path.join(distDir, 'posts', 'changelog', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guides', 'quickstart', 'index.html')), true);

      // Verify originals in docs/ are byte-for-byte untouched
      assert.equal(sha256File(largePngPath), origHashes.large);
      assert.equal(sha256File(smallPngPath), origHashes.small);
      assert.equal(sha256File(svgPath), origHashes.svg);
      assert.equal(sha256File(gifPath), origHashes.gif);

      // Inspect responsive images AND GD-9 blocks (callout, tabs, enhanced code, cards) on home page
      const homeHtmlText = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const homeAst = parse5.parse(homeHtmlText);
      const imgs = findElements(homeAst, (n) => n.tagName === 'img');
      assert.equal(imgs.length, 4);

      // Verify GD-9 block assets (style.css / view.js) are bundled locally as content-addressed assets
      const homeScripts = findElements(homeAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'));
      assert.ok(
        homeScripts.some((s) => /^assets\/view-[a-f0-9]+\.js$/.test(getAttr(s, 'src') || '')),
        'GD-9 block view.js scripts (code/tabs) must be bundled locally under assets/',
      );
      // Verify Card href="section/child.md" was rewritten to relative route "section/child/"
      const cardLinks = findElements(
        homeAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === 'section/child/',
      );
      assert.ok(cardLinks.length >= 2, 'both Card block href and Markdown link must rewrite to section/child/');

      // Verify in-article callout <aside> IS indexed by Pagefind (not ignored as sidebar chrome)
      const calloutQuery = await queryBuiltPagefind(distDir, 'nebula-callout-77', {
        mountPrefix: '/sub/docs/',
      });
      assert.equal(calloutQuery.items.length, 1, 'in-article callout block text must be searchable via Pagefind');

      const heroImg = imgs.find((i) => getAttr(i, 'alt') === 'Hero');
      assert.equal(getAttr(heroImg, 'width'), '1800');
      assert.equal(getAttr(heroImg, 'height'), '1000');
      const heroSrcset = getAttr(heroImg, 'srcset') || '';
      assert.match(heroSrcset, /480w/);
      assert.match(heroSrcset, /960w/);
      assert.match(heroSrcset, /1440w/);
      assert.match(heroSrcset, /1800w/);
      assert.ok(getAttr(heroImg, 'sizes'));

      const thumbImg = imgs.find((i) => getAttr(i, 'alt') === 'Thumb');
      assert.equal(getAttr(thumbImg, 'width'), '300');
      assert.equal(getAttr(thumbImg, 'height'), '200');
      assert.equal(hasAttr(thumbImg, 'srcset'), false, 'small image below 480px must not emit srcset');

      const svgImg = imgs.find((i) => getAttr(i, 'alt') === 'Icon');
      assert.equal(hasAttr(svgImg, 'srcset'), false);
      assert.match(getAttr(svgImg, 'src'), /\.svg$/);

      const gifImg = imgs.find((i) => getAttr(i, 'alt') === 'Animation');
      assert.equal(hasAttr(gifImg, 'srcset'), false, 'animated GIF must pass through without raster srcset');
      assert.match(getAttr(gifImg, 'src'), /\.gif$/);

      // Verify deduplicated heading IDs in promoted child page
      const childHtml = readFileSync(path.join(distDir, 'section', 'child', 'index.html'), 'utf8');
      assert.match(childHtml, /id="setup"/);
      assert.match(childHtml, /id="setup-2"/);
      assert.doesNotMatch(childHtml, /Draft Section Parent/);

      // 2. Preview build (`--include-drafts`) includes the draft and flags preview: true (blocking GD-10 deploy --skip-build!)
      const previewSummary = await runBuild({ config, includeDrafts: true, stdout: createBufferStream() });
      assert.equal(previewSummary.renderedPages, 5);
      assert.equal(previewSummary.preview, true);
      assert.equal(existsSync(path.join(distDir, 'section', 'index.html')), true);
      assert.match(readFileSync(path.join(distDir, 'section', 'index.html'), 'utf8'), /Secret draft parent content/);

      await assert.rejects(
        () => deploy({ projectRoot: projectDir, config, paths: config.paths, target: 'default', skipBuild: true }),
        (err) => err.code === 'PREVIEW_BUILD_REJECTED',
      );

      // 3. Failed rebuild rollback preserves the existing dist/ intact
      const snapshotBeforeFailure = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      await assert.rejects(
        () =>
          runBuild({
            config,
            includeDrafts: false,
            stdout: createBufferStream(),
            afterSwapHook: () => {
              throw new Error('Injected swap crash');
            },
          }),
        /Injected swap crash/,
      );
      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), snapshotBeforeFailure);
      assert.equal(existsSync(path.join(distDir, 'section', 'index.html')), true, 'rolled-back preview output stays intact');

      // 4. Broken internal link (including inside a gutendocs/card block) fails with source file + target and leaves previous dist/ intact
      writeFileSync(
        path.join(projectDir, 'docs', 'posts', 'changelog.md'),
        '---\ntitle: Changelog\n---\n\n::::cards\n:::card {"title":"Broken Card","href":"../pages/does-not-exist.md"}\nOops.\n:::\n::::\n',
      );
      await assert.rejects(
        () => runBuild({ config, includeDrafts: false, stdout: createBufferStream() }),
        (err) =>
          err instanceof BuildError &&
          err.path === 'posts/changelog.md' &&
          /does-not-exist\.md/.test(err.message),
      );
      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), snapshotBeforeFailure);

      // 5. Custom block theme omitting all data-gutendocs slots & outer <article> (with cards/callouts inside!) + custom paths.{docs,output}
      writeFileSync(
        path.join(projectDir, 'docs', 'posts', 'changelog.md'),
        '---\ntitle: Changelog\n---\n\nFixed link.\n',
      );
      mkdirSync(path.join(projectDir, 'content', 'manual'), { recursive: true });
      cpSync(path.join(projectDir, 'docs'), path.join(projectDir, 'content', 'manual'), { recursive: true });
      mkdirSync(path.join(projectDir, 'themes', 'bare-theme', 'templates'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'themes', 'bare-theme', 'style.css'),
        '/*\nTheme Name: Bare Theme\nVersion: 1.0.0\n*/\n',
      );
      writeFileSync(
        path.join(projectDir, 'themes', 'bare-theme', 'theme.json'),
        JSON.stringify({ version: 3 }, null, 2),
      );
      writeFileSync(
        path.join(projectDir, 'themes', 'bare-theme', 'templates', 'index.html'),
        '<!-- wp:group {"tagName":"main"} --><main class="wp-block-group"><!-- wp:post-title {"level":1} /--><!-- wp:post-content /--></main><!-- /wp:group -->',
      );
      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            title: 'Rich Build Docs',
            theme: 'bare-theme',
            paths: {
              docs: 'content/manual',
              output: 'build/site',
            },
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
          },
          null,
          2,
        ),
      );

      const customCfg = loadConfig(projectDir);
      const customSummary = await runBuild({ config: customCfg, includeDrafts: false, stdout: createBufferStream() });
      assert.equal(customSummary.renderedPages, 4);
      assert.equal(customSummary.relativeOutputDir, 'build/site');

      const bareOutDir = customCfg.paths.output;
      const bareHome = readFileSync(path.join(bareOutDir, 'index.html'), 'utf8');
      assert.match(bareHome, /aurora-photon-9000/);
      const bareAst = parse5.parse(bareHome);
      const bareBodyNodes = findElements(bareAst, (n) => hasAttr(n, 'data-pagefind-body'));
      assert.equal(bareBodyNodes.length, 1);
      assert.equal(
        bareBodyNodes[0].tagName,
        'main',
        'bare-theme without outer <article> must stamp data-pagefind-body on <main>, not on nested card <article>',
      );

      // Verify Pagefind actually returns BOTH main prose and in-article callout in bare-theme!
      const bareHomeHit = await queryBuiltPagefind(bareOutDir, 'aurora-photon-9000', { mountPrefix: '/' });
      assert.equal(bareHomeHit.items.length, 1);
      const bareCalloutHit = await queryBuiltPagefind(bareOutDir, 'nebula-callout-77', { mountPrefix: '/' });
      assert.equal(bareCalloutHit.items.length, 1);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
