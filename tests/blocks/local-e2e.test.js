import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { BuildError, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { startPlaygroundSession } from '../../src/playground/index.js';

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

function writeProjectConfig(projectDir, title = 'Custom Block Docs', extra = {}) {
  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, title, ...extra }, null, 2),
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
      assert.equal(summary.renderedPages, 3);
      assert.equal(summary.indexedPages, 3);
      assert.match(stdout.toString(), /Built 3 pages, \d+ assets?, indexed 3 pages -> dist\//);
      assert.doesNotMatch(stdout.toString(), /Warning \[blocks\]/);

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

      assert.equal(summary.renderedPages, 2);
      assert.equal(summary.indexedPages, 2);
      assert.match(stdout.toString(), /Built 2 pages, \d+ assets?, indexed 2 pages -> dist\//);
      assert.doesNotMatch(stdout.toString(), /Warning \[blocks\]/);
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

test(
  'live build produces equivalent output for migrated sidecar vs inline blocks and excludes explicit [] opt-outs',
  { timeout: 180_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd35-equiv-'));
    try {
      const makeEditorJs = (blockName, className = 'my-clue') => `wp.blocks.registerBlockType('${blockName}', {
  edit: (props) => wp.element.createElement('aside', wp.blockEditor.useBlockProps({ className: '${className}' }), wp.element.createElement('strong', null, props.attributes.title || ''), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});\n`;
      const sharedStyleCss = '.my-clue { border-left: 3px solid #2b6cb0; padding: 0.75rem 1rem; }\n';

      writeProjectConfig(projectDir, 'Equivalence Docs');

      // 1. Legacy two-file block (block.json + gutendocs.json)
      const legacyBlockDir = path.join(projectDir, 'blocks', 'clue-legacy');
      mkdirSync(legacyBlockDir, { recursive: true });
      writeFileSync(
        path.join(legacyBlockDir, 'block.json'),
        JSON.stringify(
          {
            apiVersion: 3,
            name: 'my-docs/clue-legacy',
            title: 'Clue Legacy',
            category: 'design',
            attributes: { title: { type: 'string', default: '' } },
            editorScript: 'file:./editor.js',
            style: 'file:./style.css',
            viewScript: 'file:./view.js',
          },
          null,
          2,
        ),
      );
      writeFileSync(
        path.join(legacyBlockDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            directive: 'clue-legacy',
            render: { tag: 'aside', className: 'my-clue', text: { tag: 'strong', attribute: 'title' } },
          },
          null,
          2,
        ),
      );
      writeFileSync(path.join(legacyBlockDir, 'editor.js'), makeEditorJs('my-docs/clue-legacy'));
      writeFileSync(
        path.join(legacyBlockDir, 'style.css'),
        `${sharedStyleCss}.my-clue-legacy-only { display: block; }\n`,
      );
      writeFileSync(
        path.join(legacyBlockDir, 'view.js'),
        'document.documentElement.dataset.gdClueLegacyViewLoaded = "1";\n',
      );

      // 2. Migrated one-file block (zero $schema, zero asset fields, zero gutendocs.json)
      const inlineBlockDir = path.join(projectDir, 'blocks', 'clue-inline');
      mkdirSync(inlineBlockDir, { recursive: true });
      writeFileSync(
        path.join(inlineBlockDir, 'block.json'),
        JSON.stringify(
          {
            apiVersion: 3,
            name: 'my-docs/clue-inline',
            title: 'Clue Inline',
            category: 'design',
            attributes: { title: { type: 'string', default: '' } },
            gutendocs: {
              version: 1,
              directive: 'clue-inline',
              render: { tag: 'aside', className: 'my-clue', text: { tag: 'strong', attribute: 'title' } },
            },
          },
          null,
          2,
        ),
      );
      writeFileSync(path.join(inlineBlockDir, 'editor.js'), makeEditorJs('my-docs/clue-inline'));
      writeFileSync(
        path.join(inlineBlockDir, 'style.css'),
        `${sharedStyleCss}.my-clue-inline-only { display: block; }\n`,
      );
      writeFileSync(
        path.join(inlineBlockDir, 'view.js'),
        'document.documentElement.dataset.gdClueInlineViewLoaded = "1";\n',
      );

      // 3. Explicit style: [] and viewScript: [] opt-out block
      const optBlockDir = path.join(projectDir, 'blocks', 'clue-optout');
      mkdirSync(optBlockDir, { recursive: true });
      writeFileSync(
        path.join(optBlockDir, 'block.json'),
        JSON.stringify({
          apiVersion: 3,
          name: 'my-docs/clue-optout',
          title: 'Clue Optout',
          category: 'design',
          attributes: { title: { type: 'string', default: '' } },
          style: [],
          viewScript: [],
          gutendocs: { version: 1, directive: 'clue-optout', render: { tag: 'aside', className: 'my-clue-optout' } },
        }),
      );
      writeFileSync(path.join(optBlockDir, 'editor.js'), makeEditorJs('my-docs/clue-optout', 'my-clue-optout'));
      writeFileSync(path.join(optBlockDir, 'style.css'), '.gd-optout-style-sentinel { color: red; }\n');
      writeFileSync(path.join(optBlockDir, 'view.js'), 'window.__GD_OPTOUT_VIEW_SENTINEL__ = true;\n');

      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Legacy Home',
          '---',
          '',
          ':::clue-legacy[Secret Hint]',
          'This is inside the custom clue directive.',
          ':::',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'inline.md'),
        [
          '---',
          'title: Inline Page',
          '---',
          '',
          ':::clue-inline[Secret Hint]',
          'This is inside the custom clue directive.',
          ':::',
          '',
        ].join('\n'),
      );
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'optout.md'),
        [
          '---',
          'title: Optout Page',
          '---',
          '',
          ':::clue-optout[Secret Hint]',
          'This is inside the custom clue directive.',
          ':::',
          '',
        ].join('\n'),
      );

      const config = loadConfig(projectDir);
      const summary = await runBuild({ config, stdout: createBufferStream(), stderr: createBufferStream() });
      assert.deepEqual(summary.warnings, []);
      assert.equal(summary.renderedPages, 3);

      const distDir = config.paths.output;
      const legacyHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const inlineHtml = readFileSync(path.join(distDir, 'inline', 'index.html'), 'utf8');
      const optHtml = readFileSync(path.join(distDir, 'optout', 'index.html'), 'utf8');

      const legacyAst = parse5.parse(legacyHtml);
      const inlineAst = parse5.parse(inlineHtml);
      const legacyArticle = findElements(legacyAst, (n) => n.tagName === 'article')[0];
      const inlineArticle = findElements(inlineAst, (n) => n.tagName === 'article')[0];
      assert.ok(legacyArticle, 'index.html: expected <article>');
      assert.ok(inlineArticle, 'inline/index.html: expected <article>');
      const legacyAsides = findElements(legacyArticle, (n) => n.tagName === 'aside');
      const inlineAsides = findElements(inlineArticle, (n) => n.tagName === 'aside');
      assert.equal(legacyAsides.length, 1, 'index.html: expected single <aside> inside <article>');
      assert.equal(inlineAsides.length, 1, 'inline/index.html: expected single <aside> inside <article>');
      const legacyAside = legacyAsides[0];
      const inlineAside = inlineAsides[0];

      const normalizeBlockSlug = (markup) =>
        markup.replace(/wp-block-my-docs-clue-(?:legacy|inline)/g, 'wp-block-my-docs-clue');
      assert.equal(
        normalizeBlockSlug(parse5.serialize(inlineAside)),
        normalizeBlockSlug(parse5.serialize(legacyAside)),
      );

      const assertDistinctAssets = (pageRel, htmlAst, cssMarker, viewMarker) => {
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
        assert.match(inlineStyles + '\n' + linkedCss, cssMarker, `${pageRel}: expected block style marker`);

        const scripts = findElements(htmlAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'));
        const hasView = scripts.some((s) => {
          const src = getAttr(s, 'src');
          if (!src || /^https?:/i.test(src)) return false;
          const scriptPath = path.resolve(pageDir, src);
          const relFromDist = path.relative(distDir, scriptPath).split(path.sep).join('/');
          if (!/^assets\/view-[a-f0-9]+\.js$/.test(relFromDist)) return false;
          return existsSync(scriptPath) && readFileSync(scriptPath, 'utf8').includes(viewMarker);
        });
        assert.equal(hasView, true, `${pageRel}: expected local view.js containing ${viewMarker}`);
      };

      assertDistinctAssets('index.html', legacyAst, /\.my-clue-legacy-only\s*\{/, 'gdClueLegacyViewLoaded');
      assertDistinctAssets('inline/index.html', inlineAst, /\.my-clue-inline-only\s*\{/, 'gdClueInlineViewLoaded');

      // Explicit style: [] and viewScript: [] opt-outs exclude sentinel files and any optout block stylesheet/script.
      const optAst = parse5.parse(optHtml);
      const optPageDir = path.dirname(path.join(distDir, 'optout', 'index.html'));
      const optInlineStyles = findElements(optAst, (n) => n.tagName === 'style').map(textOf).join('\n');
      const optLinkedCss = findElements(
        optAst,
        (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
      )
        .map((n) => getAttr(n, 'href'))
        .filter((href) => href && !/^https?:/i.test(href))
        .map((href) => {
          assert.doesNotMatch(href, /my-clue-optout|clue-optout/i, `optout stylesheet href leaked: ${href}`);
          const target = path.resolve(optPageDir, href);
          return existsSync(target) ? readFileSync(target, 'utf8') : '';
        })
        .join('\n');
      assert.doesNotMatch(
        `${optInlineStyles}\n${optLinkedCss}`,
        /my-clue-optout/,
        'optout/index.html must not load any stylesheet referencing my-clue-optout',
      );
      for (const scriptNode of findElements(optAst, (n) => n.tagName === 'script')) {
        const src = getAttr(scriptNode, 'src');
        if (src && !/^https?:/i.test(src)) {
          assert.doesNotMatch(src, /my-clue-optout|clue-optout/i, `optout script src leaked: ${src}`);
          const target = path.resolve(optPageDir, src);
          if (existsSync(target) && statSync(target).isFile()) {
            assert.doesNotMatch(
              readFileSync(target, 'utf8'),
              /my-clue-optout/,
              `optout script ${src} referenced my-clue-optout`,
            );
          }
        } else {
          assert.doesNotMatch(
            textOf(scriptNode),
            /my-clue-optout/,
            'optout inline script referenced my-clue-optout',
          );
        }
      }
      assert.doesNotMatch(optHtml, /gd-optout-style-sentinel/);
      assert.doesNotMatch(optHtml, /__GD_OPTOUT_VIEW_SENTINEL__/);
      const optAssetsDir = path.join(distDir, 'assets');
      if (existsSync(optAssetsDir)) {
        for (const name of readdirSync(optAssetsDir)) {
          assert.doesNotMatch(name, /clue-optout/i, `dist/assets emitted unexpected clue-optout asset: ${name}`);
          const full = path.join(optAssetsDir, name);
          if (!statSync(full).isFile()) continue;
          const body = readFileSync(full, 'utf8');
          assert.doesNotMatch(body, /gd-optout-style-sentinel/, `${name} leaked opted-out style.css`);
          assert.doesNotMatch(body, /__GD_OPTOUT_VIEW_SENTINEL__/, `${name} leaked opted-out view.js`);
        }
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);

test(
  'live build registers and builds a one-file mapped block identically across first install and warm .gutendocs/wordpress/core reuse',
  { timeout: 240_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd50-wp-reuse-proj-'));
    try {
      const sharedEditorJs = `wp.blocks.registerBlockType('my-docs/clue', {
  edit: (props) => wp.element.createElement('aside', wp.blockEditor.useBlockProps({ className: 'my-clue' }), wp.element.createElement('strong', null, props.attributes.title || ''), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
});\n`;
      const sharedStyleCss = '.my-clue { border-left: 3px solid #2b6cb0; padding: 0.75rem 1rem; }\n';
      const sharedViewJs = 'document.documentElement.dataset.gdClueViewLoaded = "1";\n';
      const pageMd = [
        '---',
        'title: Warm Reuse Parity',
        '---',
        '',
        ':::clue[Warm Reuse Parity]',
        'Verified across project-local WordPress first install and warm reuse.',
        ':::',
        '',
      ].join('\n');

      writeProjectConfig(projectDir, 'Warm Reuse Parity Docs', { wordpressStorage: 'project' });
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
            attributes: { title: { type: 'string', default: '' } },
            gutendocs: {
              version: 1,
              directive: 'clue',
              render: { tag: 'aside', className: 'my-clue', text: { tag: 'strong', attribute: 'title' } },
            },
          },
          null,
          2,
        ),
      );
      writeFileSync(path.join(blockDir, 'editor.js'), sharedEditorJs);
      writeFileSync(path.join(blockDir, 'style.css'), sharedStyleCss);
      writeFileSync(path.join(blockDir, 'view.js'), sharedViewJs);
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'index.md'), pageMd);

      const observedInstalled = [];
      const startSession = async (opts) => {
        const session = await startPlaygroundSession(opts);
        observedInstalled.push(Boolean(session.installed));
        return session;
      };

      const config = loadConfig(projectDir);
      const wpVersionFile = path.join(projectDir, '.gutendocs', 'wordpress', 'core', 'wp-includes', 'version.php');
      assert.equal(existsSync(wpVersionFile), false);

      const summary1 = await runBuild({
        config,
        startSession,
        stdout: createBufferStream(),
        stderr: createBufferStream(),
      });
      assert.deepEqual(summary1.warnings, []);
      assert.equal(existsSync(wpVersionFile), true, 'first build must populate .gutendocs/wordpress/core');
      const versionInoAfterInstall = statSync(wpVersionFile).ino;
      const coldHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
      const coldAst = parse5.parse(coldHtml);
      const coldArticle = parse5.serialize(findElements(coldAst, (n) => n.tagName === 'article')[0]);
      assert.match(coldArticle, /<aside class="wp-block-my-docs-clue my-clue">/);
      assertClueStyleAndViewLoaded(config.paths.output, 'index.html', coldAst);

      const summary2 = await runBuild({
        config,
        startSession,
        stdout: createBufferStream(),
        stderr: createBufferStream(),
      });
      assert.deepEqual(summary2.warnings, []);
      assert.equal(
        statSync(wpVersionFile).ino,
        versionInoAfterInstall,
        'warm build must reuse existing .gutendocs/wordpress/core without reinstalling',
      );
      const warmHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
      const warmAst = parse5.parse(warmHtml);
      const warmArticle = parse5.serialize(findElements(warmAst, (n) => n.tagName === 'article')[0]);
      assertClueStyleAndViewLoaded(config.paths.output, 'index.html', warmAst);

      assert.deepEqual(observedInstalled, [true, false]);
      assert.equal(warmArticle, coldArticle);
      assert.equal(warmHtml, coldHtml);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);
