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

function writeDynamicClueBlock(projectDir, { manifestExtra = {}, dirSlug = 'clue' } = {}) {
  const blockDir = path.join(projectDir, 'blocks', dirSlug);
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
          tone: { type: 'string', enum: ['info', 'warn'], default: 'info' },
        },
        gutendocs: { directive: 'clue' },
        ...manifestExtra,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(blockDir, 'render.php'),
    `<?php
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
$tone  = isset( $attributes['tone'] ) ? (string) $attributes['tone'] : 'info';
?>
<aside <?php echo get_block_wrapper_attributes( array( 'class' => 'my-clue', 'data-tone' => $tone ) ); ?>>
<?php if ( '' !== $title ) : ?>
<strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php if ( 'warn' === $tone ) : ?>
<h2 id="php-generated-heading">Generated Heading</h2>
<?php endif; ?>
<?php echo $content; ?>
</aside>
`,
  );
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
  return blockDir;
}

function writeProjectConfig(projectDir, siteTitle = 'Custom Block Docs', extra = {}) {
  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify({ version: 1, siteTitle, ...extra }, null, 2),
  );
}

function collectPageCss(distDir, pageRel, htmlAst) {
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
  return `${inlineStyles}\n${linkedCss}`;
}

function assertClueStyleAndViewLoaded(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  assert.match(
    collectPageCss(distDir, pageRel, htmlAst),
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
  'live build renders dynamic render.php custom block and core layout directives from Markdown on first build, keeps deterministic per-page bundled tab IDs, and bundles plain core/code copy script',
  { timeout: 180_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd57-dynamic-'));
    try {
      writeProjectConfig(projectDir);
      writeDynamicClueBlock(projectDir);
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });

      const escapedTitle = 'Watch & <check> "quoted"';
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Clue Home',
          '---',
          '',
          '## Install',
          '',
          `:::clue[${escapedTitle}]`,
          'This is inside the **custom** clue directive.',
          ':::',
          '',
          'Dynamic anchor generated by PHP: [generated](/second/#php-generated-heading).',
          '',
          '::::tabs',
          ':::tab {"label":"Linux","key":"sh"}',
          '```sh',
          'echo "plain code copy"',
          '```',
          ':::',
          ':::tab {"label":"macOS","key":"mac"}',
          'Install on macOS.',
          ':::',
          '::::',
          '',
        ].join('\n'),
      );

      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'second.md'),
        [
          '---',
          'title: Second Tabs Page',
          '---',
          '',
          `:::clue ${JSON.stringify({ title: escapedTitle, tone: 'warn' })}`,
          'This is inside the **custom** clue directive.',
          ':::',
          '',
          '::::tabs',
          ':::tab {"label":"First"}',
          'First tab on page 2.',
          ':::',
          ':::tab {"label":"Second"}',
          'Second tab on page 2.',
          ':::',
          '::::',
          '',
        ].join('\n'),
      );

      // Simulate visually saving a wrapperless dynamic block from Gutenberg -> clean directive on disk.
      const registry = discoverBlocks({ blocks: path.join(projectDir, 'blocks') });
      const seedDoc = parseDocument(Buffer.from('---\ntitle: Saved Clue\n---\n'), {
        path: path.join(projectDir, 'docs', 'pages', 'saved.md'),
        ...registry,
      });
      const savedBuffer = serializeDocument(seedDoc, {
        postContent:
          `<!-- wp:my-docs/clue ${JSON.stringify({ title: escapedTitle })} -->\n<!-- wp:paragraph -->\n<p>This is inside the <strong>custom</strong> clue directive.</p>\n<!-- /wp:paragraph -->\n<!-- /wp:my-docs/clue -->`,
      });
      assert.match(savedBuffer.toString(), /:::clue\[Watch & <check> "quoted"\]/);
      writeFileSync(path.join(projectDir, 'docs', 'pages', 'saved.md'), savedBuffer);

      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'layout.md'),
        [
          '---\ntitle: Layout Showcase\n---\n',
          '::::group\nOuter group.\n\n:::group\nInner group.\n::button [**Get** *started* `now`](./index.md "Start here")\n:::\n::::\n',
          '::::columns\n:::column\n### Left\n\n::button [Jump to install](./index.md#install)\n:::\n\n:::column\n### Right\n\nRight column copy.\n:::\n::::\n',
          ':::buttons\n::button [Docs home](./index.md)\n::button [External](https://example.com/docs)\n:::\n',
        ].join('\n'),
      );

      const config = loadConfig(projectDir);
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const summary = await runBuild({ config, stdout, stderr });

      assert.equal(summary.warnings.length, 1, `expected only the deferred dynamic anchor warning, got: ${JSON.stringify(summary.warnings)}`);
      assert.match(summary.warnings[0], /unverified-dynamic-target.*#php-generated-heading/);
      assert.equal(summary.renderedPages, 4);
      assert.equal(summary.indexedPages, 4);
      assert.match(stdout.toString(), /Built 4 pages, \d+ assets?, indexed 4 pages -> dist\//);

      const distDir = config.paths.output;
      for (const [rel, expectedTone] of [
        ['index.html', 'info'],
        ['second/index.html', 'warn'],
        ['saved/index.html', 'info'],
      ]) {
        const html = readFileSync(path.join(distDir, ...rel.split('/')), 'utf8');
        const ast = parse5.parse(html);
        const article = findElements(ast, (n) => n.tagName === 'article')[0];
        assert.ok(article, `${rel}: expected <article> container`);
        const asides = findElements(article, (n) => n.tagName === 'aside');
        assert.equal(asides.length, 1, `${rel}: expected single <aside> inside <article>`);
        const asideClasses = (getAttr(asides[0], 'class') || '').split(/\s+/);
        assert.ok(asideClasses.includes('wp-block-my-docs-clue'), `${rel}: missing wp-block-my-docs-clue`);
        assert.ok(asideClasses.includes('my-clue'), `${rel}: missing my-clue`);
        assert.equal(getAttr(asides[0], 'data-tone'), expectedTone);

        const strongs = findElements(asides[0], (n) => n.tagName === 'strong');
        assert.equal(strongs.length, 2, `${rel}: expected title <strong> plus nested **custom** <strong>`);
        assert.equal(textOf(strongs[0]), escapedTitle);
        assert.equal(textOf(strongs[1]), 'custom');
        assert.match(html, /<strong>Watch &amp; &lt;check&gt; (?:&quot;|")quoted(?:&quot;|")<\/strong>/);

        const paragraphs = findElements(asides[0], (n) => n.tagName === 'p');
        assert.equal(paragraphs.length, 1, `${rel}: expected single inner <p>`);
        assert.equal(textOf(paragraphs[0]), 'This is inside the custom clue directive.');

        assertClueStyleAndViewLoaded(distDir, rel, ast);
      }

      // Deterministic per-page bundled tab IDs: both index.html and second/index.html start at gd-tab-0-0 / gd-panel-0-0
      for (const rel of ['index.html', 'second/index.html']) {
        const html = readFileSync(path.join(distDir, ...rel.split('/')), 'utf8');
        assert.match(html, /id="gd-tab-0-0"[^>]*aria-controls="gd-panel-0-0"/, `${rel}: expected tab group 0 on each page`);
        assert.match(html, /id="gd-panel-0-0"[^>]*aria-labelledby="gd-tab-0-0"/, `${rel}: expected panel 0-0 on each page`);
        assert.match(html, /id="gd-panel-0-1"[^>]*hidden/, `${rel}: expected panel 0-1 hidden`);
      }

      // Plain core/code on index.html gets bundled copy view script in build mode
      const homeAst = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
      const homeScripts = findElements(homeAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
        .map((n) => getAttr(n, 'src'))
        .filter((src) => src && !/^https?:/i.test(src))
        .map((src) => path.resolve(distDir, src))
        .filter((full) => existsSync(full));
      assert.ok(
        homeScripts.some((full) => readFileSync(full, 'utf8').includes('data-gd-plain-code')),
        'index.html with plain core/code must bundle the plain code copy script',
      );

      // Core layout directives export native HTML, rewritten .md routes, and inline formatting
      const layoutAst = parse5.parse(readFileSync(path.join(distDir, 'layout', 'index.html'), 'utf8'));
      const layoutArticle = findElements(layoutAst, (n) => n.tagName === 'article')[0];
      const byClass = (root, tag, cls) =>
        findElements(root, (n) => n.tagName === tag && (getAttr(n, 'class') || '').split(/\s+/).includes(cls));

      const outerGroup = byClass(layoutArticle, 'div', 'wp-block-group').filter((n) => textOf(n).includes('Outer group.')).at(-1);
      assert.ok(outerGroup);
      assert.ok(byClass(outerGroup, 'div', 'wp-block-group').some((n) => n !== outerGroup && textOf(n).includes('Inner group.')));

      const cols = byClass(byClass(layoutArticle, 'div', 'wp-block-columns')[0], 'div', 'wp-block-column');
      assert.equal(cols.length, 2);
      assert.ok(textOf(cols[0]).includes('Left') && textOf(cols[0]).includes('Jump to install'));
      assert.ok(textOf(cols[1]).includes('Right') && textOf(cols[1]).includes('Right column copy.'));

      const buttonGroups = byClass(layoutArticle, 'div', 'wp-block-buttons');
      assert.equal(buttonGroups.length, 3);
      const links = buttonGroups.flatMap((g) =>
        byClass(g, 'div', 'wp-block-button').flatMap((b) =>
          byClass(b, 'a', 'wp-block-button__link').filter((a) => (getAttr(a, 'class') || '').split(/\s+/).includes('wp-element-button')),
        ),
      );
      const byText = new Map(links.map((a) => [textOf(a).trim(), a]));
      assert.equal(links.length, 4);
      assert.equal(getAttr(byText.get('Jump to install'), 'href'), '../#install');
      assert.equal(getAttr(byText.get('Docs home'), 'href'), '../');
      assert.equal(getAttr(byText.get('External'), 'href'), 'https://example.com/docs');

      const formatted = byText.get('Get started now');
      assert.equal(getAttr(formatted, 'href'), '../');
      assert.equal(getAttr(formatted, 'title'), 'Start here');
      assert.equal(textOf(findElements(formatted, (n) => n.tagName === 'strong')[0]), 'Get');
      assert.equal(textOf(findElements(formatted, (n) => n.tagName === 'em')[0]), 'started');
      assert.equal(textOf(findElements(formatted, (n) => n.tagName === 'code')[0]), 'now');
      assert.doesNotMatch(textOf(layoutArticle), /:{2,}(?:group|columns|column|buttons|button)\b/);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);

test(
  'live build honors [] asset opt-outs, standard WP resources (render, viewStyle, script, editorStyle), verifies dynamic anchors, and preserves prior dist on errors',
  { timeout: 180_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd57-assets-'));
    try {
      writeProjectConfig(projectDir, 'Opt-Out and WP Resources');

      // 1. Block with explicit style: [], viewScript: [], editorScript: [], and custom render.php + viewStyle + script + editorStyle
      const optBlockDir = path.join(projectDir, 'blocks', 'clue-optout');
      mkdirSync(path.join(optBlockDir, 'php'), { recursive: true });
      mkdirSync(path.join(optBlockDir, 'css'), { recursive: true });
      mkdirSync(path.join(optBlockDir, 'js'), { recursive: true });
      writeFileSync(
        path.join(optBlockDir, 'block.json'),
        JSON.stringify({
          apiVersion: 3,
          name: 'my-docs/clue-optout',
          title: 'Clue Optout',
          category: 'design',
          attributes: { title: { type: 'string', default: '' } },
          editorScript: [],
          style: [],
          viewScript: [],
          editorStyle: 'file:./css/editor-only.css',
          viewStyle: 'file:./css/frontend.css',
          script: 'file:./js/shared.js',
          render: 'file:./php/custom-render.php',
          gutendocs: { directive: 'clue-optout', required: ['title'] },
        }),
      );
      writeFileSync(
        path.join(optBlockDir, 'php', 'custom-render.php'),
        '<?php echo "<section " . get_block_wrapper_attributes( array( "class" => "my-clue-optout" ) ) . "><strong>" . esc_html( $attributes["title"] ?? "" ) . "</strong><h2 id=\\"rendered-anchor\\">Rendered</h2>" . $content . "</section>";\n',
      );
      writeFileSync(path.join(optBlockDir, 'css', 'editor-only.css'), '.gd-editor-style-sentinel { outline: 2px dashed red; }\n');
      writeFileSync(path.join(optBlockDir, 'css', 'frontend.css'), '.my-clue-optout { padding: 11px; }\n');
      writeFileSync(path.join(optBlockDir, 'js', 'shared.js'), 'document.documentElement.dataset.gdSharedScript = "1";\n');
      writeFileSync(path.join(optBlockDir, 'editor.js'), 'window.__GD_OPTOUT_EDITOR_SENTINEL__ = true;\n');
      writeFileSync(path.join(optBlockDir, 'style.css'), '.gd-optout-style-sentinel { color: red; }\n');
      writeFileSync(path.join(optBlockDir, 'view.js'), 'window.__GD_OPTOUT_VIEW_SENTINEL__ = true;\n');

      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Optout Page',
          '---',
          '',
          ':::clue-optout[Secret Hint]',
          'Rendered via custom render.php with viewStyle.',
          ':::',
          '',
          '[valid dynamic anchor](#rendered-anchor)',
          '',
        ].join('\n'),
      );

      const config = loadConfig(projectDir);
      const summary = await runBuild({ config, stdout: createBufferStream(), stderr: createBufferStream() });
      assert.equal(summary.warnings.length, 1, `expected only the deferred dynamic anchor warning, got: ${JSON.stringify(summary.warnings)}`);
      assert.match(summary.warnings[0], /unverified-dynamic-target.*#rendered-anchor/);
      assert.equal(summary.renderedPages, 1);

      const distDir = config.paths.output;
      const optHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const optAst = parse5.parse(optHtml);
      assert.match(optHtml, /<section[^>]*my-clue-optout[^>]*><strong>Secret Hint<\/strong>/);
      assert.match(collectPageCss(distDir, 'index.html', optAst), /\.my-clue-optout\s*\{\s*padding:\s*11px;/);
      assert.doesNotMatch(optHtml, /gd-optout-style-sentinel/);
      assert.doesNotMatch(optHtml, /gd-editor-style-sentinel/);
      assert.doesNotMatch(optHtml, /__GD_OPTOUT_VIEW_SENTINEL__/);
      assert.doesNotMatch(optHtml, /__GD_OPTOUT_EDITOR_SENTINEL__/);

      const assetsDir = path.join(distDir, 'assets');
      let foundSharedScript = false;
      if (existsSync(assetsDir)) {
        for (const name of readdirSync(assetsDir)) {
          const full = path.join(assetsDir, name);
          if (!statSync(full).isFile()) continue;
          const body = readFileSync(full, 'utf8');
          if (body.includes('gdSharedScript')) foundSharedScript = true;
          assert.doesNotMatch(body, /gd-optout-style-sentinel/, `${name} leaked opted-out style.css`);
          assert.doesNotMatch(body, /gd-editor-style-sentinel/, `${name} leaked editorStyle into dist/`);
          assert.doesNotMatch(body, /__GD_OPTOUT_VIEW_SENTINEL__/, `${name} leaked opted-out view.js`);
        }
      }
      assert.equal(foundSharedScript, true, 'declared block script must bundle into dist/assets/');

      // Broken anchor targeting a dynamic render.php page fails at build time and keeps prior dist/ intact.
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Broken Dynamic Anchor',
          '---',
          '',
          ':::clue-optout[Secret Hint]',
          'Body.',
          ':::',
          '',
          '[broken dynamic anchor](#does-not-exist-in-php)',
          '',
        ].join('\n'),
      );
      await assert.rejects(
        () => runBuild({ config, stdout: createBufferStream(), stderr: createBufferStream() }),
        (err) => err instanceof BuildError && /does-not-exist-in-php/.test(err.message),
      );
      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), optHtml);

      // Invalid wrapperless block comment fails before publishing and keeps prior dist/ intact.
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Broken Fallback\n---\n\nIntro.\n<!-- wp:my-docs/clue-optout {"unknownAttr":true} /-->\n',
      );
      await assert.rejects(
        () => runBuild({ config, stdout: createBufferStream(), stderr: createBufferStream() }),
        (err) =>
          err instanceof BuildError &&
          /my-docs\/clue-optout/.test(err.message) &&
          /unknownAttr/.test(err.message),
      );
      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), optHtml);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);

test(
  'live build registers and builds a dynamic render.php block identically across first install and warm shared WP core reuse',
  { timeout: 240_000 },
  async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd57-wp-reuse-proj-'));
    const sharedCacheDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd57-wp-cache-'));
    const prevWpCacheDir = process.env.GUTENDOCS_WP_CACHE_DIR;
    process.env.GUTENDOCS_WP_CACHE_DIR = sharedCacheDir;
    try {
      writeProjectConfig(projectDir, 'Warm Reuse Parity Docs');
      writeDynamicClueBlock(projectDir);
      mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Warm Reuse Parity',
          '---',
          '',
          ':::clue[Warm Reuse Parity]',
          'Verified across shared WordPress first install and warm reuse.',
          ':::',
          '',
        ].join('\n'),
      );

      const observedInstalled = [];
      let resolvedWpVer = null;
      const startSession = async (opts) => {
        const session = await startPlaygroundSession(opts);
        observedInstalled.push(Boolean(session.installed));
        resolvedWpVer = session.wordpressVersion;
        return session;
      };

      const config = loadConfig(projectDir);

      const summary1 = await runBuild({
        config,
        startSession,
        stdout: createBufferStream(),
        stderr: createBufferStream(),
      });
      assert.deepEqual(summary1.warnings, []);
      assert.ok(resolvedWpVer);
      const wpVersionFile = path.join(sharedCacheDir, resolvedWpVer, 'core', 'wp-includes', 'version.php');
      assert.equal(existsSync(wpVersionFile), true, 'first build must populate shared WP core cache');
      const versionInoAfterInstall = statSync(wpVersionFile).ino;
      const coldHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
      const coldAst = parse5.parse(coldHtml);
      const coldArticleNode = findElements(coldAst, (n) => n.tagName === 'article')[0];
      const coldArticle = parse5.serialize(coldArticleNode);
      const coldAside = findElements(coldArticleNode, (n) => n.tagName === 'aside')[0];
      assert.ok(coldAside, 'cold build must render <aside> for my-docs/clue');
      const coldAsideClasses = (getAttr(coldAside, 'class') || '').split(/\s+/);
      assert.ok(coldAsideClasses.includes('wp-block-my-docs-clue') && coldAsideClasses.includes('my-clue'));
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
        'warm build must reuse existing shared WP core without reinstalling',
      );
      const warmHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
      const warmAst = parse5.parse(warmHtml);
      const warmArticle = parse5.serialize(findElements(warmAst, (n) => n.tagName === 'article')[0]);
      assertClueStyleAndViewLoaded(config.paths.output, 'index.html', warmAst);

      assert.deepEqual(observedInstalled, [true, false]);
      assert.equal(warmArticle, coldArticle);
      assert.equal(warmHtml, coldHtml);
    } finally {
      if (prevWpCacheDir === undefined) delete process.env.GUTENDOCS_WP_CACHE_DIR;
      else process.env.GUTENDOCS_WP_CACHE_DIR = prevWpCacheDir;
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(sharedCacheDir, { recursive: true, force: true });
    }
  },
);
