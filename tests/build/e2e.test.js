import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH, deploy, verifyBuildManifest } from '../../src/deploy/index.js';
import { resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import {
  createBufferStream,
  createRichBuildProject,
  listFilesRecursive,
  queryBuiltPagefind,
  REPO_ROOT,
  sha256File,
} from './e2e-helpers.js';

const NESTED_FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'nested-docs');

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
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'preview build (--include-drafts) renders draft pages, flags preview manifest, and blocks deploy --skip-build',
  { timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-preview-'));

    try {
      const { projectDir } = await createRichBuildProject(workDir);
      const config = loadConfig(projectDir);
      const distDir = config.paths.output;

      const previewSummary = await runBuild({ config, includeDrafts: true, stdout: createBufferStream() });
      assert.equal(previewSummary.renderedPages, 5);
      assert.equal(previewSummary.preview, true);
      assert.equal(existsSync(path.join(distDir, 'section', 'index.html')), true);
      assert.match(readFileSync(path.join(distDir, 'section', 'index.html'), 'utf8'), /Secret draft parent content/);

      await assert.rejects(
        () => deploy({ projectRoot: projectDir, config, paths: config.paths, target: 'default', skipBuild: true }),
        (err) => err.code === 'PREVIEW_BUILD_REJECTED',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
