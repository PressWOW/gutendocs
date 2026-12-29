import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { loadConfig } from '../../src/config/index.js';
import { BuildError, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import {
  createBufferStream,
  createRichBuildProject,
  queryBuiltPagefind,
  sha256File,
} from './e2e-helpers.js';

test(
  'rich end-to-end build: excludes drafts, promotes child, generates responsive Sharp images, keeps docs/ untouched, and indexes GD-9 blocks',
  { timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-rich-'));

    try {
      const { projectDir, origHashes, largePngPath, smallPngPath, svgPath, gifPath } =
        await createRichBuildProject(workDir);

      // Standard build (excludes draft parent, promotes published child, generates responsive images)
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
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'custom bare-theme omitting slots and custom paths.{docs,output} indexes main + callouts and preserves previous output on broken card link',
  { timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-bare-'));

    try {
      const { projectDir } = await createRichBuildProject(workDir);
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
            siteTitle: 'Rich Build Docs',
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

      // Broken internal link (including inside a gutendocs/card block) fails before Playground boot
      // with source file + target and leaves previous build/site/ intact
      // (atomic-swap rollback on afterSwapHook error is covered in tests/build/unit.test.js with mockSession)
      const snapshotBeforeFailure = readFileSync(path.join(bareOutDir, 'index.html'), 'utf8');
      writeFileSync(
        path.join(projectDir, 'content', 'manual', 'posts', 'changelog.md'),
        '---\ntitle: Changelog\n---\n\n::::cards\n:::card {"title":"Broken Card","href":"../pages/does-not-exist.md"}\nOops.\n:::\n::::\n',
      );
      await assert.rejects(
        () => runBuild({ config: customCfg, includeDrafts: false, stdout: createBufferStream() }),
        (err) =>
          err instanceof BuildError &&
          err.path === 'posts/changelog.md' &&
          /does-not-exist\.md/.test(err.message),
      );
      assert.equal(readFileSync(path.join(bareOutDir, 'index.html'), 'utf8'), snapshotBeforeFailure);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
