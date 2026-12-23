import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { BuildError, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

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

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

function writeClueBlock(projectDir, sidecar, extra = {}) {
  const blockDir = path.join(projectDir, 'blocks', 'clue');
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    path.join(blockDir, 'block.json'),
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'my-docs/clue',
        title: 'Clue',
        category: 'design',
        attributes: {
          title: { type: 'string', default: '' },
          ...extra.attributes,
        },
        editorScript: 'file:./editor.js',
        style: 'file:./style.css',
        viewScript: 'file:./view.js',
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(blockDir, 'gutendocs.json'), JSON.stringify(sidecar, null, 2));
  writeFileSync(
    path.join(blockDir, 'editor.js'),
    `wp.blocks.registerBlockType('my-docs/clue', {
  edit: (props) => wp.element.createElement(
    'aside',
    wp.blockEditor.useBlockProps({ className: 'my-clue' }),
    wp.element.createElement('strong', null, props.attributes.title || ''),
    wp.element.createElement(wp.blockEditor.InnerBlocks)
  ),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});\n`,
  );
  writeFileSync(
    path.join(blockDir, 'style.css'),
    '.my-clue { border-left: 3px solid #2b6cb0; padding: 0.75rem 1rem; }\n',
  );
  writeFileSync(
    path.join(blockDir, 'view.js'),
    'document.documentElement.dataset.gdClueViewLoaded = "1";\n',
  );
}

function writeProjectConfig(projectDir, title = 'Custom Block Docs') {
  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title }, null, 2),
  );
}

function assertClueStyleAndViewLoaded(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  const inlineStyles = findElements(htmlAst, (n) => n.tagName === 'style').map(textOf).join('\n');
  const linkedCss = findElements(
    htmlAst,
    (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
  )
    .map((n) => getAttr(n, 'href'))
    .filter((href) => href && !/^https?:/i.test(href))
    .map((href) => {
      const target = path.resolve(pageDir, href);
      return existsSync(target) ? readFileSync(target, 'utf8') : '';
    })
    .join('\n');
  assert.match(
    inlineStyles + '\n' + linkedCss,
    /\.my-clue\s*\{/,
    `${pageRel}: blocks/clue/style.css must be loaded in the built page`,
  );

  const scripts = findElements(htmlAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'));
  const hasClueView = scripts.some((s) => {
    const src = getAttr(s, 'src');
    if (!src || /^https?:/i.test(src)) return false;
    const scriptPath = path.resolve(pageDir, src);
    const relFromDist = path.relative(distDir, scriptPath).split(path.sep).join('/');
    if (!/^assets\/view-[a-f0-9]+\.js$/.test(relFromDist)) return false;
    return existsSync(scriptPath) && readFileSync(scriptPath, 'utf8').includes('gdClueViewLoaded');
  });
  assert.equal(hasClueView, true, `${pageRel}: blocks/clue/view.js must be bundled locally under assets/`);
}

test(
  'live build preserves corrected GD-19 blocks/clue output for Markdown and visually-saved directives with zero warnings',
  { timeout: 180_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd21-clue-'));
    try {
      writeProjectConfig(projectDir);
      writeClueBlock(projectDir, {
        version: 1,
        directive: 'clue',
        render: {
          tag: 'aside',
          className: 'my-clue',
          text: { tag: 'strong', attribute: 'title' },
        },
      });
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });

      const markdownSource = [
        '---',
        'title: Clue Home',
        '---',
        '',
        ':::clue[Secret Hint]',
        'This is inside the custom clue directive.',
        ':::',
        '',
      ].join('\n');
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), markdownSource);

      const jsonSource = [
        '---',
        'title: Clue JSON',
        '---',
        '',
        ':::clue {"title":"Secret Hint"}',
        'This is inside the custom clue directive.',
        ':::',
        '',
      ].join('\n');
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'json-form.md'), jsonSource);

      // Simulate visually saving a wrapperless block from Gutenberg -> clean directive on disk.
      const registry = discoverBlocks({ blocks: path.join(projectDir, 'blocks') });
      const seedDoc = parseDocument(Buffer.from('---\ntitle: Saved Clue\n---\n'), {
        path: path.join(projectDir, 'docs', 'pages', 'saved.md'),
        ...registry,
      });
      const savedBuffer = serializeDocument(seedDoc, {
        postContent:
          '<!-- wp:my-docs/clue {"title":"Secret Hint"} -->\n<!-- wp:paragraph -->\n<p>This is inside the custom clue directive.</p>\n<!-- /wp:paragraph -->\n<!-- /wp:my-docs/clue -->',
      });
      assert.match(savedBuffer.toString(), /:::clue\[Secret Hint\]/);
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'saved.md'), savedBuffer);

      const config = loadConfig(projectDir);
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const summary = await runBuild({ config, stdout, stderr });

      assert.deepEqual(summary.warnings, []);
      assert.equal(stderr.toString(), '');
      assert.match(
        stdout.toString(),
        /^No siteUrl configured\. Skipping canonical and social URLs, sitemap and RSS\.\nBuilt 3 pages, \d+ assets?, indexed 3 pages -> dist\/\n$/,
      );

      const distDir = config.paths.output;
      for (const rel of ['index.html', 'json-form/index.html', 'saved/index.html']) {
        const html = readFileSync(path.join(distDir, ...rel.split('/')), 'utf8');
        const ast = parse5.parse(html);
        const article = findElements(ast, (n) => n.tagName === 'article')[0];
        assert.ok(article, `${rel}: expected <article> container`);
        const asides = findElements(article, (n) => n.tagName === 'aside');
        assert.equal(asides.length, 1, `${rel}: expected single <aside> inside <article>`);
        assert.equal(getAttr(asides[0], 'class'), 'wp-block-my-docs-clue my-clue');
        assert.equal(getAttr(asides[0], 'data-title'), undefined);

        const strongs = findElements(asides[0], (n) => n.tagName === 'strong');
        assert.equal(strongs.length, 1, `${rel}: expected single <strong>`);
        assert.equal(textOf(strongs[0]), 'Secret Hint');

        const paragraphs = findElements(asides[0], (n) => n.tagName === 'p');
        assert.equal(paragraphs.length, 1, `${rel}: expected single inner <p>`);
        assert.equal(textOf(paragraphs[0]), 'This is inside the custom clue directive.');

        assertClueStyleAndViewLoaded(distDir, rel, ast);
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);

test(
  'live build warns once for minimal GD-9 sidecar, preserves raw wrapper with migration warning, and keeps prior dist on invalid fallback',
  { timeout: 180_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd21-compat-'));
    try {
      writeProjectConfig(projectDir, 'Minimal Block Compat');
      writeClueBlock(
        projectDir,
        { version: 1, directive: 'clue', aliases: ['hint'] }, // Minimal GD-9 sidecar without render
      );
      const quietDir = path.join(projectDir, 'blocks', 'quiet');
      mkdirSync(quietDir, { recursive: true });
      writeFileSync(
        path.join(quietDir, 'block.json'),
        JSON.stringify({
          apiVersion: 3,
          name: 'my-docs/quiet',
          title: 'Quiet',
          category: 'design',
          attributes: { label: { type: 'string' } },
          editorScript: 'file:./editor.js',
        }),
      );
      writeFileSync(
        path.join(quietDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, directive: 'quiet', render: {} }),
      );
      writeFileSync(
        path.join(quietDir, 'editor.js'),
        "wp.blocks.registerBlockType('my-docs/quiet', { edit: () => null, save: () => null });\n",
      );

      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Minimal Home',
          '---',
          '',
          ':::clue[Secret Hint]',
          'Body inside default clue wrapper.',
          ':::',
          '',
          ':::hint[Second Hint]',
          'Alias occurrence.',
          ':::',
          '',
          ':::quiet {"label":"shh"}',
          ':::',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'legacy.md'),
        [
          '---',
          'title: Legacy Wrapper',
          '---',
          '',
          '<!-- wp:my-docs/clue {"title":"Legacy"} -->',
          '<section class="legacy-clue"><strong>Legacy</strong>',
          '<!-- wp:paragraph -->',
          '<p>Keep legacy wrapper.</p>',
          '<!-- /wp:paragraph -->',
          '</section>',
          '<!-- /wp:my-docs/clue -->',
          '',
        ].join('\n'),
      );

      const config = loadConfig(projectDir);
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const summary = await runBuild({ config, stdout, stderr });

      assert.match(
        stdout.toString(),
        /^No siteUrl configured\. Skipping canonical and social URLs, sitemap and RSS\.\nBuilt 2 pages, \d+ assets?, indexed 2 pages -> dist\/\n$/,
      );
      assert.equal(summary.warnings.length, 2);
      assert.match(summary.warnings[0], /^Warning \[blocks\]:.*my-docs\/clue.*pages\/index\.md:5.*<div>/);
      assert.match(summary.warnings[1], /^Warning \[blocks\]:.*my-docs\/clue.*pages\/legacy\.md:5.*raw Gutenberg wrapper/);
      assert.equal(stderr.toString(), summary.warnings.join('\n') + '\n');
      assert.doesNotMatch(stderr.toString(), /my-docs\/quiet/);

      const distDir = config.paths.output;
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const homeAst = parse5.parse(homeHtml);
      const clueDivs = findElements(
        homeAst,
        (n) => n.tagName === 'div' && getAttr(n, 'class') === 'wp-block-my-docs-clue',
      );
      assert.equal(clueDivs.length, 2);
      assert.equal(getAttr(clueDivs[0], 'data-title'), 'Secret Hint');
      assert.equal(getAttr(clueDivs[1], 'data-title'), 'Second Hint');
      assert.equal(
        findElements(
          homeAst,
          (n) => n.tagName === 'div' && getAttr(n, 'class') === 'wp-block-my-docs-quiet',
        ).length,
        1,
      );

      const legacyHtml = readFileSync(path.join(distDir, 'legacy', 'index.html'), 'utf8');
      const legacyAst = parse5.parse(legacyHtml);
      assert.equal(
        findElements(
          legacyAst,
          (n) => n.tagName === 'section' && getAttr(n, 'class') === 'legacy-clue',
        ).length,
        1,
      );
      assert.doesNotMatch(legacyHtml, /wp-block-my-docs-clue/);

      // Invalid wrapperless fallback fails before publishing and keeps prior dist/ intact.
      const priorHomeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'legacy.md'),
        '---\ntitle: Broken Fallback\n---\n\nIntro.\n<!-- wp:my-docs/clue {"unknownAttr":true} /-->\n',
      );
      await assert.rejects(
        () => runBuild({ config, stdout: createBufferStream(), stderr: createBufferStream() }),
        (err) =>
          err instanceof BuildError &&
          /pages\/legacy\.md:6/.test(err.message) &&
          /my-docs\/clue/.test(err.message) &&
          /unknownAttr/.test(err.message),
      );
      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), priorHomeHtml);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);
