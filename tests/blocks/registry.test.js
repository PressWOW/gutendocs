import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseFragment } from 'parse5';
import { buildDirectives, discoverBlocks, buildPostContent } from '../../src/blocks/index.js';
import { BuildError } from '../../src/build/errors.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

function createTempBlocks(t) {
  const root = mkdtempSync(join(tmpdir(), 'gd-blocks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blocks = join(root, 'custom');
  mkdirSync(blocks, { recursive: true });
  return { root, blocks };
}

function addBlock(blocksRoot, slug, metadataOverrides = {}, mapping = {}, extra = {}) {
  const folder = join(blocksRoot, slug);
  mkdirSync(folder, { recursive: true });
  const write = (file, data) =>
    writeFileSync(join(folder, file), typeof data === 'string' ? data : JSON.stringify(data));
  const blockJson = {
    apiVersion: 3,
    name: `my-docs/${slug}`,
    title: slug[0].toUpperCase() + slug.slice(1),
    category: 'text',
    attributes: {},
    editorScript: 'file:./editor.js',
    ...metadataOverrides,
  };
  write('block.json', blockJson);
  write(
    'editor.js',
    extra.editorJs ??
      `wp.blocks.registerBlockType(${JSON.stringify(blockJson.name)}, {
    edit: () => wp.element.createElement(wp.blockEditor.InnerBlocks),
    save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
  });`,
  );
  if (metadataOverrides.style === 'file:./style.css') write('style.css', extra.styleCss ?? '');
  if (metadataOverrides.viewScript === 'file:./view.js') write('view.js', extra.viewJs ?? '');
  if (mapping !== null) write('gutendocs.json', mapping);
  return { folder, write };
}

function project(t, overrides = {}, mapping = {}) {
  const { blocks } = createTempBlocks(t);
  const { folder, write } = addBlock(
    blocks,
    'hint',
    {
      name: 'demo/hint',
      title: 'Hint',
      attributes: { level: { type: 'integer' }, kind: { enum: ['short', 'long'] } },
      style: 'file:./style.css',
      viewScript: 'file:./view.js',
      ...overrides,
    },
    mapping === null ? null : { version: 1, directive: 'hint', aliases: ['clue'], ...mapping },
  );
  return { blocks, folder, write };
}

function renderWithWarnings(doc, registry, documentPath = 'docs/pages/demo.md') {
  const warnings = [];
  const html = buildPostContent(doc, {
    blocks: registry.blocks,
    documentPath,
    onWarning: (warning) => warnings.push(warning),
  });
  return { html, warnings };
}

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

function assertActionableSidecarError(err, blockName, fieldPattern) {
  assert.match(err.message, /gutendocs\.json/, `expected file path in: ${err.message}`);
  assert.ok(err.message.includes(blockName), `expected block name "${blockName}" in: ${err.message}`);
  assert.match(err.message, fieldPattern, `expected field ${fieldPattern} in: ${err.message}`);
  return true;
}

test('local plugin never executes in Node and handles nested edits, aliases and fallback', (t) => {
  const paths = project(t);
  const registry = discoverBlocks(paths);
  assert.equal(registry.blocks.get('demo/hint').files.style, join(paths.folder, 'style.css'));
  const source = '---\ntitle: Demo\n---\n::::clue {"level":2}\n:::tip\n**Look** here\n:::\n::::\n';
  const doc = parseDocument(Buffer.from(source), { path: 'docs/pages/demo.md', ...registry });

  // Edit-mode postContent stays wrapperless.
  assert.match(doc.postContent, /<!-- wp:demo\/hint \{"level":2\} -->\n<!-- wp:gutendocs\/callout/);
  assert.doesNotMatch(doc.postContent, /wp-block-demo-hint|<div\b/);

  // Build-mode postContent emits the default wrapper, data-*, nested built-in callout, and one warning.
  const { html, warnings } = renderWithWarnings(doc, registry, 'docs/pages/demo.md');
  assert.match(html, /^<!-- wp:demo\/hint \{"level":2\} -->\n<div class="wp-block-demo-hint" data-level="2">/);
  assert.match(html, /<!-- wp:gutendocs\/callout \{"tone":"tip"\} -->\n<div class="wp-block-gutendocs-callout" role="note" data-tone="tip"><strong>Tip<\/strong>/);
  assert.match(html, /<\/div>\n<!-- \/wp:demo\/hint -->$/);
  assert.equal(html.match(/<div class="wp-block-demo-hint"/g).length, 1);
  assert.equal(html.match(/<\/div>/g).length, 2);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'default-render');
  assert.equal(warnings[0].blockName, 'demo/hint');
  assert.equal(warnings[0].path, 'docs/pages/demo.md');
  assert.equal(warnings[0].line, 4);

  const save = (postContent) => serializeDocument(doc, { postContent }).toString();
  assert.equal(save(doc.postContent.replace('Look', 'Read')), source.replace('Look', 'Read'));
  assert.match(
    save(doc.postContent.replace('"level":2', '"level":2,"unknown":true')),
    /<!-- wp:demo\/hint .*"unknown":true/,
  );
  for (const bad of ['"level":1.5', '"kind":"bad"', '"unknown":true']) {
    assert.throws(
      () => parseDocument(Buffer.from(source.replace('"level":2', bad)), registry),
      /Invalid attributes/,
    );
  }
});

test('sidecar and project directory are optional', (t) => {
  const paths = project(t, {}, null);
  assert.ok(discoverBlocks(paths).blocks.has('demo/hint'));
  assert.equal(discoverBlocks(paths).directives.has('hint'), false);
  const bundledKeys = [...discoverBlocks().blocks.keys()];
  assert.ok(bundledKeys.length > 0, 'expected bundled blocks');
  assert.deepEqual(
    [...discoverBlocks({ blocks: join(paths.folder, 'absent') }).blocks.keys()],
    bundledKeys,
  );
});

for (const [description, metadata, mapping, error] of [
  ['duplicate name', { name: 'gutendocs/cards' }, {}, /duplicate block name/],
  ['duplicate alias', {}, { aliases: ['tip'] }, /duplicate directive/],
  ['invalid alias', {}, { aliases: ['not valid'] }, /directive/],
  ['old API', { apiVersion: 2 }, {}, /apiVersion 3/],
  ['unknown version', {}, { version: 2 }, /version 1/],
  ['unsafe path', { style: 'file:./../style.css' }, {}, /style.css/],
  ['remote script', { viewScript: 'https://example.com/view.js' }, {}, /view.js/],
  ['server render', { render: 'file:./../index.php' }, {}, /render/],
  ['bad schema', { attributes: { count: { type: 'float' } } }, {}, /schema/],
])
  test('rejects ' + description, (t) => {
    const paths = project(t, metadata, mapping);
    assert.throws(() => discoverBlocks(paths), error);
  });

test('rejects missing assets, symlinks and PHP even outside referenced files', (t) => {
  const paths = project(t);
  const asset = join(paths.folder, 'view.js');
  rmSync(asset);
  assert.throws(() => discoverBlocks(paths), /view.js: missing asset/);
  symlinkSync(import.meta.filename, asset);
  assert.throws(() => discoverBlocks(paths), /symbolic link/);
  rmSync(asset);
  paths.write('view.js', '');
  mkdirSync(join(paths.folder, 'extra'));
  paths.write('extra/server.PHP', '');
  assert.throws(() => discoverBlocks(paths), /plugins\//);
});

test('GD-19 blocks/clue example renders compact, JSON, and visually-saved wrapperless blocks identically with zero warnings', (t) => {
  // Title-only GD-19 schema
  const titleOnlyEnv = createTempBlocks(t);
  addBlock(
    titleOnlyEnv.blocks,
    'clue',
    {
      attributes: { title: { type: 'string', default: '' } },
      style: 'file:./style.css',
      viewScript: 'file:./view.js',
    },
    {
      version: 1,
      directive: 'clue',
      render: {
        tag: 'aside',
        className: 'my-clue',
        text: { tag: 'strong', attribute: 'title' },
      },
    },
  );
  const titleOnlyRegistry = discoverBlocks({ blocks: titleOnlyEnv.blocks });
  const compactSource =
    '---\ntitle: Clue\n---\n:::clue[Secret Hint]\nThis is inside the custom clue directive.\n:::\n';
  const jsonSource =
    '---\ntitle: Clue\n---\n:::clue {"title":"Secret Hint"}\nThis is inside the custom clue directive.\n:::\n';
  const compactDoc = parseDocument(Buffer.from(compactSource), {
    path: 'docs/pages/clue.md',
    ...titleOnlyRegistry,
  });
  const jsonDoc = parseDocument(Buffer.from(jsonSource), {
    path: 'docs/pages/clue.md',
    ...titleOnlyRegistry,
  });

  // Edit imports remain wrapperless.
  assert.doesNotMatch(compactDoc.postContent, /<aside|<strong>|wp-block-my-docs-clue/);
  assert.equal(serializeDocument(compactDoc), compactDoc.buffer);

  const compactBuild = renderWithWarnings(compactDoc, titleOnlyRegistry, 'docs/pages/clue.md');
  const jsonBuild = renderWithWarnings(jsonDoc, titleOnlyRegistry, 'docs/pages/clue.md');
  assert.deepEqual(compactBuild.warnings, []);
  assert.deepEqual(jsonBuild.warnings, []);
  assert.equal(compactBuild.html, jsonBuild.html);

  const frag = parseFragment(compactBuild.html);
  const asides = findElements(frag, (n) => n.tagName === 'aside');
  assert.equal(asides.length, 1);
  assert.equal(getAttr(asides[0], 'class'), 'wp-block-my-docs-clue my-clue');
  assert.equal(getAttr(asides[0], 'data-title'), undefined);
  const strongs = findElements(asides[0], (n) => n.tagName === 'strong');
  assert.equal(strongs.length, 1);
  assert.equal(textOf(strongs[0]), 'Secret Hint');
  const paragraphs = findElements(asides[0], (n) => n.tagName === 'p');
  assert.equal(paragraphs.length, 1);
  assert.equal(textOf(paragraphs[0]), 'This is inside the custom clue directive.');

  // Visually saved wrapperless Gutenberg block round-trips to clean compact directive syntax.
  const emptyDoc = parseDocument(Buffer.from('---\ntitle: Clue\n---\n'), {
    path: 'docs/pages/clue.md',
    ...titleOnlyRegistry,
  });
  const savedPostContent =
    '<!-- wp:my-docs/clue {"title":"Secret Hint"} -->\n<!-- wp:paragraph -->\n<p>This is inside the custom clue directive.</p>\n<!-- /wp:paragraph -->\n<!-- /wp:my-docs/clue -->';
  const savedBuffer = serializeDocument(emptyDoc, { postContent: savedPostContent });
  assert.equal(savedBuffer.toString(), compactSource);
  assert.doesNotMatch(savedBuffer.toString(), /<aside|<strong>/);
  const reparsed = parseDocument(savedBuffer, { path: 'docs/pages/clue.md', ...titleOnlyRegistry });
  assert.equal(reparsed.postContent, compactDoc.postContent);
  assert.equal(renderWithWarnings(reparsed, titleOnlyRegistry, 'docs/pages/clue.md').html, compactBuild.html);

  // Full extensions.md variant with tone + render.data: { level: "tone" }
  const fullEnv = createTempBlocks(t);
  addBlock(
    fullEnv.blocks,
    'clue',
    {
      attributes: {
        title: { type: 'string', default: '' },
        tone: { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'clue',
      render: {
        tag: 'aside',
        className: 'my-clue',
        text: { tag: 'strong', attribute: 'title' },
        data: { level: 'tone' },
      },
    },
  );
  const fullRegistry = discoverBlocks({ blocks: fullEnv.blocks });
  const fullSource =
    '---\ntitle: Clue\n---\n:::clue {"title":"Secret Hint","tone":"important"}\nThis is inside the custom clue directive.\n:::\n';
  const fullEmpty = parseDocument(Buffer.from('---\ntitle: Clue\n---\n'), {
    path: 'docs/pages/full.md',
    ...fullRegistry,
  });
  const fullSaved = serializeDocument(fullEmpty, {
    postContent:
      '<!-- wp:my-docs/clue {"title":"Secret Hint","tone":"important"} -->\n<!-- wp:paragraph -->\n<p>This is inside the custom clue directive.</p>\n<!-- /wp:paragraph -->\n<!-- /wp:my-docs/clue -->',
  });
  assert.equal(fullSaved.toString(), fullSource);
  const fullDoc = parseDocument(fullSaved, { path: 'docs/pages/full.md', ...fullRegistry });
  const fullBuild = renderWithWarnings(fullDoc, fullRegistry, 'docs/pages/full.md');
  assert.deepEqual(fullBuild.warnings, []);
  const fullFrag = parseFragment(fullBuild.html);
  const fullAside = findElements(fullFrag, (n) => n.tagName === 'aside');
  assert.equal(fullAside.length, 1);
  assert.equal(getAttr(fullAside[0], 'class'), 'wp-block-my-docs-clue my-clue');
  assert.equal(getAttr(fullAside[0], 'data-level'), 'important');
  assert.equal(getAttr(fullAside[0], 'data-tone'), undefined);
  assert.equal(getAttr(fullAside[0], 'data-title'), undefined);
  assert.equal(textOf(findElements(fullAside[0], (n) => n.tagName === 'strong')[0]), 'Secret Hint');
  assert.equal(
    textOf(findElements(fullAside[0], (n) => n.tagName === 'p')[0]),
    'This is inside the custom clue directive.',
  );
});

test('supports all allowed container tags, text tags, and ASCII whitespace className tokens', (t) => {
  const containerTags = ['div', 'aside', 'section', 'article', 'blockquote'];
  const textTags = ['strong', 'span', 'em', 'small', 'p', 'h2', 'h3', 'h4', 'h5', 'h6'];
  const { blocks } = createTempBlocks(t);

  for (const tag of containerTags) {
    addBlock(
      blocks,
      `box-${tag}`,
      { attributes: { label: { type: 'string' } } },
      {
        version: 1,
        directive: `box-${tag}`,
        render: {
          tag,
          className: ' \t alpha \n\f\r beta_2-x ',
          text: { tag: 'span', attribute: 'label' },
        },
      },
    );
  }
  for (const textTag of textTags) {
    addBlock(
      blocks,
      `txt-${textTag}`,
      { attributes: { label: { type: 'string' } } },
      {
        version: 1,
        directive: `txt-${textTag}`,
        render: { tag: 'div', text: { tag: textTag, attribute: 'label' } },
      },
    );
  }
  const registry = discoverBlocks({ blocks });

  for (const tag of containerTags) {
    const doc = parseDocument(
      Buffer.from(`---\ntitle: Tags\n---\n:::box-${tag} {"label":"Hi"}\n:::\n`),
      registry,
    );
    const { html, warnings } = renderWithWarnings(doc, registry);
    assert.deepEqual(warnings, []);
    const el = findElements(parseFragment(html), (n) => n.tagName === tag);
    assert.equal(el.length, 1);
    assert.equal(getAttr(el[0], 'class'), `wp-block-my-docs-box-${tag} alpha beta_2-x`);
  }
  for (const textTag of textTags) {
    const doc = parseDocument(
      Buffer.from(`---\ntitle: Text Tags\n---\n:::txt-${textTag} {"label":"Heading"}\n:::\n`),
      registry,
    );
    const { html, warnings } = renderWithWarnings(doc, registry);
    assert.deepEqual(warnings, []);
    const el = findElements(parseFragment(html), (n) => n.tagName === textTag);
    assert.equal(el.length, 1);
    assert.equal(textOf(el[0]), 'Heading');
  }
});

test('explicit render:{} silences default warnings while omitted render warns once per block across occurrences and aliases', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'loud',
    { attributes: { note: { type: 'string' } } },
    { version: 1, directive: 'loud', aliases: ['shout'] },
  );
  addBlock(
    blocks,
    'quiet',
    { attributes: { note: { type: 'string' } } },
    { version: 1, directive: 'quiet', render: {} },
  );
  addBlock(
    blocks,
    'unused',
    { attributes: { note: { type: 'string' } } },
    { version: 1, directive: 'unused' },
  );
  const registry = discoverBlocks({ blocks });
  const source = [
    '---',
    'title: Warnings',
    '---',
    ':::loud {"note":"first"}',
    ':::',
    '',
    ':::shout {"note":"second"}',
    ':::',
    '',
    ':::loud {"note":"third"}',
    ':::',
    '',
    ':::quiet {"note":"shh"}',
    ':::',
    '',
  ].join('\n');
  const doc = parseDocument(Buffer.from(source), { path: 'docs/pages/warn.md', ...registry });
  const { html, warnings } = renderWithWarnings(doc, registry, 'docs/pages/warn.md');

  const loudDivs = findElements(
    parseFragment(html),
    (n) => n.tagName === 'div' && getAttr(n, 'class') === 'wp-block-my-docs-loud',
  );
  assert.equal(loudDivs.length, 3);
  assert.deepEqual(
    loudDivs.map((el) => getAttr(el, 'data-note')),
    ['first', 'second', 'third'],
  );

  const quietDivs = findElements(
    parseFragment(html),
    (n) => n.tagName === 'div' && getAttr(n, 'class') === 'wp-block-my-docs-quiet',
  );
  assert.equal(quietDivs.length, 1);
  assert.equal(getAttr(quietDivs[0], 'data-note'), 'shh');

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'default-render');
  assert.equal(warnings[0].blockName, 'my-docs/loud');
  assert.equal(warnings[0].path, 'docs/pages/warn.md');
  assert.equal(warnings[0].line, 4);
  assert.match(warnings[0].message, /Warning \[blocks\]:/);
  assert.match(warnings[0].message, /my-docs\/loud/);
  assert.match(warnings[0].message, /docs\/pages\/warn\.md:4/);
  assert.match(warnings[0].message, /<div>/);
  assert.match(warnings[0].message, /save\(\)/);
  assert.match(warnings[0].message, /"render"/);
});

test('resolves block.json defaults without overwriting present values and serializes all attribute types deterministically', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'panel',
    {
      attributes: {
        title: { type: 'string', default: 'Default Title' },
        reqWithDefault: { type: 'string', default: 'general' },
        expanded: { type: 'boolean', default: true },
        level: { type: 'integer', default: 5 },
        ratio: { type: 'number' },
        emptyStr: { type: 'string' },
        optAbsent: { type: 'string' },
        nothing: { type: 'null' },
        hintLevel: { type: 'integer' },
        URLValue: { type: 'string' },
        step2Title: { type: 'string' },
        meta: { type: 'object' },
        items: { type: 'array' },
        gdp: { type: 'string' },
        wordpress: { type: 'string' },
        pagefinder: { type: 'string' },
        gutendoc: { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'panel',
      required: ['reqWithDefault'],
      render: {
        tag: 'section',
        text: { tag: 'h3', attribute: 'title' },
        data: {},
      },
    },
  );
  const registry = discoverBlocks({ blocks });

  // Omitted attributes pick up block.json defaults; optAbsent omitted; defaults never written into postContent.
  const omittedDoc = parseDocument(
    Buffer.from('---\ntitle: Defaults\n---\n<!-- wp:my-docs/panel /-->\n'),
    registry,
  );
  assert.doesNotMatch(omittedDoc.postContent, /Default Title/);
  const omittedBuild = renderWithWarnings(omittedDoc, registry);
  assert.deepEqual(omittedBuild.warnings, []);
  const omittedEl = findElements(parseFragment(omittedBuild.html), (n) => n.tagName === 'section')[0];
  assert.equal(textOf(findElements(omittedEl, (n) => n.tagName === 'h3')[0]), 'Default Title');
  assert.equal(getAttr(omittedEl, 'data-req-with-default'), 'general');
  assert.equal(getAttr(omittedEl, 'data-expanded'), 'true');
  assert.equal(getAttr(omittedEl, 'data-level'), '5');
  assert.equal(getAttr(omittedEl, 'data-opt-absent'), undefined);
  assert.equal(getAttr(omittedEl, 'data-title'), undefined);

  // Explicit false, 0, "", null, negative/float numbers, objects/arrays, and whitespace-only text.
  const attrs = {
    title: '',
    expanded: false,
    level: 0,
    ratio: 3.5,
    emptyStr: '',
    nothing: null,
    hintLevel: -42,
    URLValue: 'https://example.test',
    step2Title: 'Second',
    meta: { z: 1, a: { d: 4, b: 2 } },
    items: [{ y: 2, x: 1 }, 'keep-order', 0],
    gdp: 'ok',
    wordpress: 'ok',
    pagefinder: 'ok',
    gutendoc: 'ok',
  };
  const explicitDoc = parseDocument(
    Buffer.from(`---\ntitle: Explicit\n---\n:::panel ${JSON.stringify(attrs)}\n:::\n`),
    registry,
  );
  const explicitBuild = renderWithWarnings(explicitDoc, registry);
  assert.deepEqual(explicitBuild.warnings, []);
  const el = findElements(parseFragment(explicitBuild.html), (n) => n.tagName === 'section')[0];
  assert.equal(findElements(el, (n) => n.tagName === 'h3').length, 0, 'empty string must omit text element');
  assert.equal(getAttr(el, 'data-expanded'), 'false');
  assert.equal(getAttr(el, 'data-level'), '0');
  assert.equal(getAttr(el, 'data-ratio'), '3.5');
  assert.equal(getAttr(el, 'data-empty-str'), '');
  assert.equal(getAttr(el, 'data-nothing'), 'null');
  assert.equal(getAttr(el, 'data-hint-level'), '-42');
  assert.equal(getAttr(el, 'data-urlvalue'), 'https://example.test');
  assert.equal(getAttr(el, 'data-step2-title'), 'Second');
  assert.equal(getAttr(el, 'data-meta'), '{"a":{"b":2,"d":4},"z":1}');
  assert.equal(getAttr(el, 'data-items'), '[{"x":1,"y":2},"keep-order",0]');
  assert.equal(getAttr(el, 'data-gdp'), 'ok');
  assert.equal(getAttr(el, 'data-wordpress'), 'ok');
  assert.equal(getAttr(el, 'data-pagefinder'), 'ok');
  assert.equal(getAttr(el, 'data-gutendoc'), 'ok');

  // Whitespace is preserved verbatim in render.text.
  const wsDoc = parseDocument(
    Buffer.from('---\ntitle: WS\n---\n:::panel {"title":"  Keep  spaces  "}\n:::\n'),
    registry,
  );
  assert.equal(
    textOf(findElements(parseFragment(renderWithWarnings(wsDoc, registry).html), (n) => n.tagName === 'h3')[0]),
    '  Keep  spaces  ',
  );
  const wsOnlyDoc = parseDocument(
    Buffer.from('---\ntitle: WSOnly\n---\n:::panel {"title":"   "}\n:::\n'),
    registry,
  );
  assert.equal(
    textOf(
      findElements(parseFragment(renderWithWarnings(wsOnlyDoc, registry).html), (n) => n.tagName === 'h3')[0],
    ),
    '   ',
  );
});

test('empty and self-closing directives and raw comments still emit the container wrapper', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'clue',
    { attributes: { title: { type: 'string' } } },
    {
      version: 1,
      directive: 'clue',
      render: { tag: 'aside', className: 'my-clue', text: { tag: 'strong', attribute: 'title' } },
    },
  );
  const registry = discoverBlocks({ blocks });

  for (const body of [
    ':::clue\n:::',
    ':::clue[Only Title]\n:::',
    '<!-- wp:my-docs/clue /-->',
    '<!-- wp:my-docs/clue {"title":"Self"} /-->',
  ]) {
    const doc = parseDocument(Buffer.from(`---\ntitle: Empty\n---\n${body}\n`), registry);
    const { html, warnings } = renderWithWarnings(doc, registry);
    assert.deepEqual(warnings, []);
    assert.match(html, /^<!-- wp:my-docs\/clue(?: \{"title":"[^"]+"\})? -->\n<aside class="wp-block-my-docs-clue my-clue">/);
    assert.match(html, /<\/aside>\n<!-- \/wp:my-docs\/clue -->$/);
  }
});

test('aliases set aliasAttribute on directives only (never inferred on raw comments) and nested blocks render once', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'clue',
    {
      attributes: {
        kind: { type: 'string', enum: ['clue', 'hint', 'secret'] },
        title: { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'clue',
      aliases: ['hint', 'secret'],
      aliasAttribute: 'kind',
      render: { tag: 'aside', className: 'my-clue', text: { tag: 'strong', attribute: 'title' } },
    },
  );
  addBlock(
    blocks,
    'outer',
    { attributes: { label: { type: 'string' } } },
    {
      version: 1,
      directive: 'outer',
      render: { tag: 'section', text: { tag: 'h2', attribute: 'label' } },
    },
  );
  const registry = discoverBlocks({ blocks });

  // Directive sets aliasAttribute and explicit JSON overrides it.
  const aliasDoc = parseDocument(
    Buffer.from(
      '---\ntitle: Aliases\n---\n:::hint[Quick]\n:::\n\n:::hint {"kind":"secret","title":"Override"}\n:::\n\n<!-- wp:my-docs/clue {"title":"Raw"} /-->\n',
    ),
    registry,
  );
  const aliasBuild = renderWithWarnings(aliasDoc, registry);
  assert.deepEqual(aliasBuild.warnings, []);
  const asides = findElements(parseFragment(aliasBuild.html), (n) => n.tagName === 'aside');
  assert.equal(asides.length, 3);
  assert.equal(getAttr(asides[0], 'data-kind'), 'hint');
  assert.equal(getAttr(asides[1], 'data-kind'), 'secret');
  assert.equal(getAttr(asides[2], 'data-kind'), undefined, 'raw comment must not infer aliasAttribute');

  // Required aliasAttribute without default fails on raw wrapperless comment.
  const reqEnv = createTempBlocks(t);
  addBlock(
    reqEnv.blocks,
    'req-alias',
    { attributes: { kind: { type: 'string', enum: ['req-alias', 'alt'] } } },
    { version: 1, directive: 'req-alias', aliases: ['alt'], aliasAttribute: 'kind', required: ['kind'], render: {} },
  );
  const reqRegistry = discoverBlocks({ blocks: reqEnv.blocks });
  const rawMissingAlias = parseDocument(
    Buffer.from('---\ntitle: Missing Alias\n---\n<!-- wp:my-docs/req-alias /-->\n'),
    { path: 'docs/pages/raw-alias.md', ...reqRegistry },
  );
  assert.throws(
    () => renderWithWarnings(rawMissingAlias, reqRegistry, 'docs/pages/raw-alias.md'),
    (err) => err instanceof BuildError && /docs\/pages\/raw-alias\.md:4/.test(err.message) && /kind/.test(err.message),
  );

  // Nested local-in-local, built-in-in-local, and local-in-built-in render once in source order.
  const nestedSource = [
    '---',
    'title: Nested',
    '---',
    '::::::outer {"label":"Root"}',
    ':::::clue[Inner]',
    '::::note[Callout]',
    ':::hint[Deep]',
    'Leaf text.',
    ':::',
    '::::',
    ':::::',
    '::::::',
    '',
  ].join('\n');
  const nestedDoc = parseDocument(Buffer.from(nestedSource), registry);
  const nestedBuild = renderWithWarnings(nestedDoc, registry);
  assert.deepEqual(nestedBuild.warnings, []);
  const frag = parseFragment(nestedBuild.html);
  assert.equal(findElements(frag, (n) => n.tagName === 'section').length, 1);
  assert.equal(
    findElements(frag, (n) => n.tagName === 'aside' && getAttr(n, 'class') === 'wp-block-my-docs-clue my-clue')
      .length,
    2,
  );
  assert.equal(
    findElements(
      frag,
      (n) =>
        n.tagName === 'div' &&
        getAttr(n, 'class') === 'wp-block-gutendocs-callout' &&
        getAttr(n, 'role') === 'note',
    ).length,
    1,
  );
  assert.equal((nestedBuild.html.match(/Leaf text\./g) ?? []).length, 1);
  assert.ok(nestedBuild.html.indexOf('Root') < nestedBuild.html.indexOf('Inner'));
  assert.ok(nestedBuild.html.indexOf('Inner') < nestedBuild.html.indexOf('Callout'));
  assert.ok(nestedBuild.html.indexOf('Callout') < nestedBuild.html.indexOf('Deep'));
});

test('raw HTML wrapper on mapped local block is preserved verbatim with deduplicated saved-wrapper warning', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'clue',
    { attributes: { title: { type: 'string' } } },
    { version: 1, directive: 'clue' }, // No render field -> tests saved-wrapper skips default-render!
  );
  const registry = discoverBlocks({ blocks });

  // Only a raw wrapper (with legacy extra attribute) -> saved-wrapper warning only, no default-render warning.
  const wrappedOnly = parseDocument(
    Buffer.from(
      '---\ntitle: Wrapped\n---\n<!-- wp:my-docs/clue {"title":"Legacy","oldFlag":true} -->\n<aside class="custom-legacy"><strong>Legacy</strong>\n<!-- wp:gutendocs/callout {"tone":"tip"} -->\n<!-- wp:paragraph -->\n<p>Inside legacy.</p>\n<!-- /wp:paragraph -->\n<!-- /wp:gutendocs/callout -->\n</aside>\n<!-- /wp:my-docs/clue -->\n',
    ),
    { path: 'docs/pages/wrapped.md', ...registry },
  );
  const wrappedOnlyRes = renderWithWarnings(wrappedOnly, registry, 'docs/pages/wrapped.md');
  assert.equal(wrappedOnlyRes.warnings.length, 1);
  assert.equal(wrappedOnlyRes.warnings[0].kind, 'saved-wrapper');
  assert.equal(wrappedOnlyRes.warnings[0].blockName, 'my-docs/clue');
  assert.equal(wrappedOnlyRes.warnings[0].path, 'docs/pages/wrapped.md');
  assert.equal(wrappedOnlyRes.warnings[0].line, 4);
  assert.match(wrappedOnlyRes.warnings[0].message, /"render"/);
  assert.match(wrappedOnlyRes.warnings[0].message, /InnerBlocks\.Content/);
  assert.match(wrappedOnlyRes.warnings[0].message, /markup-only/);
  assert.doesNotMatch(wrappedOnlyRes.html, /wp-block-my-docs-clue/, 'must not double-wrap saved wrapper');
  assert.match(wrappedOnlyRes.html, /<aside class="custom-legacy"><strong>Legacy<\/strong>/);
  assert.match(wrappedOnlyRes.html, /<div class="wp-block-gutendocs-callout" role="note" data-tone="tip">/);

  // Raw wrapper + whitespace-only wrapperless block + normal directive -> 1 saved-wrapper, 1 default-render in order.
  const mixedDoc = parseDocument(
    Buffer.from(
      [
        '---',
        'title: Mixed',
        '---',
        '<!-- wp:my-docs/clue {"title":"First"} -->',
        '<aside class="first-wrap"><span>First</span></aside>',
        '<!-- /wp:my-docs/clue -->',
        '',
        '<!-- wp:my-docs/clue {"title":"Second"} -->',
        '<aside class="second-wrap"><span>Second</span></aside>',
        '<!-- /wp:my-docs/clue -->',
        '',
        '<!-- wp:my-docs/clue {"title":"Whitespace"} -->',
        '   ',
        '<!-- wp:paragraph -->',
        '<p>Body</p>',
        '<!-- /wp:paragraph -->',
        '   ',
        '<!-- /wp:my-docs/clue -->',
        '',
        ':::clue[Fourth]',
        ':::',
        '',
      ].join('\n'),
    ),
    { path: 'docs/pages/mixed.md', ...registry },
  );
  const mixedRes = renderWithWarnings(mixedDoc, registry, 'docs/pages/mixed.md');
  assert.deepEqual(
    mixedRes.warnings.map((w) => [w.kind, w.line]),
    [
      ['saved-wrapper', 4],
      ['default-render', 12],
    ],
  );
  assert.equal((mixedRes.html.match(/wp-block-my-docs-clue/g) ?? []).length, 2);
});

test('markup-only blocks and built-in gutendocs/* blocks stay unchanged with zero warnings', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'markup',
    {
      attributes: {
        body: { type: 'string', source: 'html', selector: 'p' },
      },
    },
    null, // No gutendocs.json
  );
  const registry = discoverBlocks({ blocks });
  const source = [
    '---',
    'title: Unchanged',
    '---',
    ':::note[Built-in]',
    'Keep built-in.',
    ':::',
    '',
    '<!-- wp:my-docs/markup -->',
    '<div class="raw-markup"><p>Raw</p></div>',
    '<!-- /wp:my-docs/markup -->',
    '',
    '<!-- wp:my-docs/markup /-->',
    '',
  ].join('\n');
  const doc = parseDocument(Buffer.from(source), registry);
  const { html, warnings } = renderWithWarnings(doc, registry);
  assert.deepEqual(warnings, []);
  assert.match(html, /<div class="wp-block-gutendocs-callout" role="note" data-tone="note"><strong>Built-in<\/strong>/);
  assert.match(html, /<div class="raw-markup"><p>Raw<\/p><\/div>/);
  assert.match(html, /<!-- wp:my-docs\/markup \/-->/);
  assert.doesNotMatch(html, /wp-block-my-docs-markup/);
});

test('escapes XSS quotes, HTML, and scripts in render.text and data-* attributes', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'safe',
    {
      attributes: {
        title: { type: 'string' },
        note: { type: 'string' },
        meta: { type: 'object' },
      },
    },
    {
      version: 1,
      directive: 'safe',
      render: { tag: 'aside', text: { tag: 'strong', attribute: 'title' } },
    },
  );
  const registry = discoverBlocks({ blocks });
  const payloadTitle = '</aside><script>alert(1)</script> & "quoted"';
  const payloadNote = '" onclick="alert(1)" ><script>x</script>&';
  const attrs = { title: payloadTitle, note: payloadNote, meta: { bad: payloadNote } };
  const doc = parseDocument(
    Buffer.from(`---\ntitle: XSS\n---\n:::safe ${JSON.stringify(attrs)}\n:::\n`),
    registry,
  );
  const { html, warnings } = renderWithWarnings(doc, registry);
  assert.deepEqual(warnings, []);
  assert.doesNotMatch(html, /<script>/i);
  assert.match(html, /&lt;\/aside&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; "quoted"/);
  assert.match(html, /data-note="&quot; onclick=&quot;alert\(1\)&quot; &gt;&lt;script&gt;x&lt;\/script&gt;&amp;"/);

  const frag = parseFragment(html);
  assert.equal(findElements(frag, (n) => n.tagName === 'script').length, 0);
  const aside = findElements(frag, (n) => n.tagName === 'aside')[0];
  assert.equal(getAttr(aside, 'onclick'), undefined);
  assert.equal(textOf(findElements(aside, (n) => n.tagName === 'strong')[0]), payloadTitle);
  assert.equal(getAttr(aside, 'data-note'), payloadNote);
  assert.deepEqual(JSON.parse(getAttr(aside, 'data-meta')), { bad: payloadNote });
});

test('explicit render.data resolves invalid automatic suffixes and camelCase/kebab collisions', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'resolved',
    {
      attributes: {
        _private: { type: 'string' },
        hintLevel: { type: 'string' },
        'hint-level': { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'resolved',
      render: {
        data: {
          private: '_private',
          'level-camel': 'hintLevel',
          'level-kebab': 'hint-level',
        },
      },
    },
  );
  const registry = discoverBlocks({ blocks });
  const doc = parseDocument(
    Buffer.from(
      '---\ntitle: Resolved\n---\n:::resolved {"_private":"a","hintLevel":"b","hint-level":"c"}\n:::\n',
    ),
    registry,
  );
  const { html, warnings } = renderWithWarnings(doc, registry);
  assert.deepEqual(warnings, []);
  const el = findElements(parseFragment(html), (n) => n.tagName === 'div')[0];
  assert.equal(getAttr(el, 'data-private'), 'a');
  assert.equal(getAttr(el, 'data-level-camel'), 'b');
  assert.equal(getAttr(el, 'data-level-kebab'), 'c');
});

for (const [label, attrs, sidecar, fieldPattern] of [
  ['unknown top-level wrapper', {}, { wrapper: '<aside>' }, /wrapper/],
  ['unknown top-level template', {}, { template: './clue.html' }, /template/],
  ['explicit null render', {}, { render: null }, /render/],
  ['explicit null aliases', {}, { aliases: null }, /aliases/],
  ['explicit null aliasAttribute', {}, { aliasAttribute: null }, /aliasAttribute/],
  ['explicit null required', {}, { required: null }, /required/],
  ['non-object render', {}, { render: [] }, /render/],
  ['unknown render key html', {}, { render: { html: '<div/>' } }, /render\.html/],
  ['unknown render key style', {}, { render: { style: 'color:red' } }, /render\.style/],
  ['explicit null render.tag', {}, { render: { tag: null } }, /render\.tag/],
  ['explicit null render.className', {}, { render: { className: null } }, /render\.className/],
  ['explicit null render.text', {}, { render: { text: null } }, /render\.text/],
  ['explicit null render.data', {}, { render: { data: null } }, /render\.data/],
  ['non-object render.text', {}, { render: { text: 'title' } }, /render\.text/],
  ['non-object render.data', {}, { render: { data: ['a'] } }, /render\.data/],
  [
    'unknown render.text.className',
    { title: { type: 'string' } },
    { render: { text: { tag: 'strong', attribute: 'title', className: 'x' } } },
    /render\.text\.className/,
  ],
  [
    'explicit null render.data value',
    { title: { type: 'string' } },
    { render: { data: { level: null } } },
    /render\.data\.level/,
  ],
  ['uppercase render.tag DIV', {}, { render: { tag: 'DIV' } }, /render\.tag/],
  ['disallowed render.tag script', {}, { render: { tag: 'script' } }, /render\.tag/],
  ['disallowed render.tag details', {}, { render: { tag: 'details' } }, /render\.tag/],
  ['disallowed render.tag summary', {}, { render: { tag: 'summary' } }, /render\.tag/],
  ['disallowed render.tag figcaption', {}, { render: { tag: 'figcaption' } }, /render\.tag/],
  ['disallowed render.tag span', {}, { render: { tag: 'span' } }, /render\.tag/],
  [
    'uppercase render.text.tag STRONG',
    { title: { type: 'string' } },
    { render: { text: { tag: 'STRONG', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag div',
    { title: { type: 'string' } },
    { render: { text: { tag: 'div', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag script',
    { title: { type: 'string' } },
    { render: { text: { tag: 'script', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag details',
    { title: { type: 'string' } },
    { render: { text: { tag: 'details', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag summary',
    { title: { type: 'string' } },
    { render: { text: { tag: 'summary', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag figcaption',
    { title: { type: 'string' } },
    { render: { text: { tag: 'figcaption', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'disallowed render.text.tag h1',
    { title: { type: 'string' } },
    { render: { text: { tag: 'h1', attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  [
    'missing render.text.tag',
    { title: { type: 'string' } },
    { render: { text: { attribute: 'title' } } },
    /render\.text\.tag/,
  ],
  ['empty className', {}, { render: { className: '' } }, /render\.className/],
  ['whitespace-only className', {}, { render: { className: ' \t\n\f\r ' } }, /render\.className/],
  ['non-ASCII whitespace className', {}, { render: { className: 'a\u00A0b' } }, /render\.className/],
  ['invalid className token', {}, { render: { className: '1bad' } }, /render\.className/],
  ['duplicate className token', {}, { render: { className: 'foo foo' } }, /render\.className/],
  [
    'className duplicating generated class',
    {},
    { render: { className: 'wp-block-my-docs-invalid' } },
    /render\.className/,
  ],
  ['missing render.text.attribute', {}, { render: { text: { tag: 'strong' } } }, /render\.text\.attribute/],
  [
    'non-string render.text.attribute value',
    { title: { type: 'string' } },
    { render: { text: { tag: 'strong', attribute: 42 } } },
    /render\.text\.attribute/,
  ],
  [
    'undeclared render.text.attribute',
    {},
    { render: { text: { tag: 'strong', attribute: 'title' } } },
    /render\.text\.attribute/,
  ],
  [
    'non-string schema for render.text.attribute',
    { count: { type: 'integer' } },
    { render: { text: { tag: 'strong', attribute: 'count' } } },
    /render\.text\.attribute/,
  ],
  [
    'enum-only schema for render.text.attribute',
    { mode: { enum: ['a', 'b'] } },
    { render: { text: { tag: 'strong', attribute: 'mode' } } },
    /render\.text\.attribute/,
  ],
  [
    'invalid explicit data suffix Upper',
    { a: { type: 'string' } },
    { render: { data: { Upper: 'a' } } },
    /render\.data\.Upper/,
  ],
  [
    'invalid explicit data suffix bad_name',
    { a: { type: 'string' } },
    { render: { data: { bad_name: 'a' } } },
    /render\.data\.bad_name/,
  ],
  [
    'invalid explicit data suffix 1bad',
    { a: { type: 'string' } },
    { render: { data: { '1bad': 'a' } } },
    /render\.data\.1bad/,
  ],
  [
    'invalid explicit data suffix double hyphen',
    { a: { type: 'string' } },
    { render: { data: { 'a--b': 'a' } } },
    /render\.data\.a--b/,
  ],
  [
    'undeclared attribute in render.data',
    {},
    { render: { data: { level: 'missing' } } },
    /render\.data\.level/,
  ],
  [
    'duplicate source across render.text and render.data',
    { title: { type: 'string' } },
    { render: { text: { tag: 'strong', attribute: 'title' }, data: { label: 'title' } } },
    /render\.data\.label/,
  ],
  [
    'duplicate source within render.data',
    { tone: { type: 'string' } },
    { render: { data: { a: 'tone', b: 'tone' } } },
    /render\.data\.b/,
  ],
  [
    'automatic camelCase/kebab collision',
    { hintLevel: { type: 'string' }, 'hint-level': { type: 'string' } },
    {},
    /attributes\.hint-level/,
  ],
  [
    'explicit vs automatic suffix collision',
    { hintLevel: { type: 'string' }, other: { type: 'string' } },
    { render: { data: { 'hint-level': 'other' } } },
    /attributes\.hintLevel/,
  ],
  ['reserved explicit suffix gd', { a: { type: 'string' } }, { render: { data: { gd: 'a' } } }, /render\.data\.gd/],
  [
    'reserved explicit suffix gd-foo',
    { a: { type: 'string' } },
    { render: { data: { 'gd-foo': 'a' } } },
    /render\.data\.gd-foo/,
  ],
  [
    'reserved explicit suffix gutendocs',
    { a: { type: 'string' } },
    { render: { data: { gutendocs: 'a' } } },
    /render\.data\.gutendocs/,
  ],
  [
    'reserved explicit suffix gutendocs-x',
    { a: { type: 'string' } },
    { render: { data: { 'gutendocs-x': 'a' } } },
    /render\.data\.gutendocs-x/,
  ],
  ['reserved explicit suffix wp', { a: { type: 'string' } }, { render: { data: { wp: 'a' } } }, /render\.data\.wp/],
  [
    'reserved explicit suffix wp-x',
    { a: { type: 'string' } },
    { render: { data: { 'wp-x': 'a' } } },
    /render\.data\.wp-x/,
  ],
  [
    'reserved explicit suffix pagefind',
    { a: { type: 'string' } },
    { render: { data: { pagefind: 'a' } } },
    /render\.data\.pagefind/,
  ],
  [
    'reserved explicit suffix pagefind-body',
    { a: { type: 'string' } },
    { render: { data: { 'pagefind-body': 'a' } } },
    /render\.data\.pagefind-body/,
  ],
  ['reserved auto suffix gdFoo', { gdFoo: { type: 'string' } }, {}, /attributes\.gdFoo/],
  ['reserved auto suffix gutendocsBar', { gutendocsBar: { type: 'string' } }, {}, /attributes\.gutendocsBar/],
  ['reserved auto suffix wpFoo', { wpFoo: { type: 'string' } }, {}, /attributes\.wpFoo/],
  ['reserved auto suffix pagefindBody', { pagefindBody: { type: 'string' } }, {}, /attributes\.pagefindBody/],
  ['invalid auto suffix _private', { _private: { type: 'string' } }, {}, /attributes\._private/],
  [
    'source attribute on mapped block',
    { body: { type: 'string', source: 'html', selector: 'p' } },
    {},
    /attributes\.body/,
  ],
]) {
  test('rejects invalid sidecar: ' + label, (t) => {
    const { blocks } = createTempBlocks(t);
    addBlock(blocks, 'invalid', { attributes: attrs }, { version: 1, directive: 'invalid', ...sidecar });
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => assertActionableSidecarError(err, 'my-docs/invalid', fieldPattern),
    );
  });
}

test('wrapperless fallback validation throws BuildError with path, line, block, and offending attribute', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'clue',
    {
      attributes: {
        title: { type: 'string' },
        level: { type: 'integer' },
        flag: { type: 'boolean' },
        kind: { type: 'string', enum: ['note', 'warn'] },
      },
    },
    { version: 1, directive: 'clue', required: ['kind'], render: {} },
  );
  const registry = discoverBlocks({ blocks });

  const cases = [
    ['unknown attribute', '{"kind":"note","extra":true}', /extra/],
    ['wrong type string for integer', '{"kind":"note","level":1.5}', /level/],
    ['wrong type string for boolean', '{"kind":"note","flag":"yes"}', /flag/],
    ['wrong type number for string', '{"kind":"note","title":9}', /title/],
    ['out-of-enum value', '{"kind":"bad"}', /kind/],
    ['missing required attribute', '{"title":"No kind"}', /kind/],
  ];

  for (const [label, jsonAttrs, fieldPattern] of cases) {
    const source = [
      '---',
      'title: Bad Fallback',
      '---',
      '',
      'Intro paragraph.',
      `<!-- wp:my-docs/clue ${jsonAttrs} /-->`,
      '',
    ].join('\n');
    const doc = parseDocument(Buffer.from(source), { path: 'docs/pages/bad.md', ...registry });
    assert.throws(
      () => renderWithWarnings(doc, registry, 'docs/pages/bad.md'),
      (err) => {
        assert.ok(err instanceof BuildError, `${label}: expected BuildError`);
        assert.equal(err.path, 'docs/pages/bad.md');
        assert.match(err.message, /docs\/pages\/bad\.md:6/, `${label}: ${err.message}`);
        assert.match(err.message, /my-docs\/clue/, `${label}: ${err.message}`);
        assert.match(err.message, fieldPattern, `${label}: ${err.message}`);
        return true;
      },
    );
  }
});

test('line numbers stay exact with UTF-8 BOM and CRLF line endings for warnings and errors', (t) => {
  const { blocks } = createTempBlocks(t);
  addBlock(
    blocks,
    'clue',
    { attributes: { title: { type: 'string' } } },
    { version: 1, directive: 'clue' },
  );
  const registry = discoverBlocks({ blocks });

  const warnSource = '\uFEFF---\r\ntitle: CRLF\r\n---\r\n\r\n:::clue[Hi]\r\nBody\r\n:::\r\n';
  const warnDoc = parseDocument(Buffer.from(warnSource), { path: 'docs/pages/crlf.md', ...registry });
  const { warnings } = renderWithWarnings(warnDoc, registry, 'docs/pages/crlf.md');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].line, 5);
  assert.match(warnings[0].message, /docs\/pages\/crlf\.md:5/);

  const errSource = '\uFEFF---\r\ntitle: CRLF Err\r\n---\r\n\r\n<!-- wp:my-docs/clue {"bad":1} /-->\r\n';
  const errDoc = parseDocument(Buffer.from(errSource), { path: 'docs/pages/crlf-err.md', ...registry });
  assert.throws(
    () => renderWithWarnings(errDoc, registry, 'docs/pages/crlf-err.md'),
    (err) => err instanceof BuildError && /docs\/pages\/crlf-err\.md:5/.test(err.message),
  );
});

test('buildDirectives works standalone without discoverBlocks and rejects non-finite numbers cleanly', () => {
  const blocks = new Map([
    [
      'my-docs/metric',
      {
        name: 'my-docs/metric',
        metadata: { attributes: { score: { type: 'number' }, count: { type: 'integer' } } },
        mapping: { version: 1, directive: 'metric', render: {} },
      },
    ],
  ]);
  const directives = buildDirectives(blocks);
  const entry = directives.get('metric');
  assert.equal(entry.name, 'my-docs/metric');
  assert.equal(entry.validate({ score: 1.5, count: 2 }), true);
  assert.equal(entry.validate({ score: Number.NaN }), false);
  assert.equal(entry.validate({ score: Number.POSITIVE_INFINITY }), false);
  assert.equal(entry.validate({ count: Number.NaN }), false);

  // Missing directive key reports an actionable missing-key error rather than "undefined".
  const missingDirective = new Map([
    ['my-docs/missing', { name: 'my-docs/missing', mapping: { version: 1 } }],
  ]);
  assert.throws(
    () => buildDirectives(missingDirective),
    (err) => /missing required key "directive"/.test(err.message) && !/undefined/.test(err.message),
  );
});

// --- GD-35: One-file block metadata, automatic asset discovery, overrides, opt-outs, and safety ---

function addRawBlock(blocksRoot, slug, blockJson, files = {}) {
  const folder = join(blocksRoot, slug);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, 'block.json'),
    typeof blockJson === 'string' ? blockJson : JSON.stringify(blockJson, null, 2),
  );
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(folder, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return folder;
}

const DEFAULT_HINT_EDITOR = `wp.blocks.registerBlockType('demo/hint', {
  edit: () => wp.element.createElement(wp.blockEditor.InnerBlocks),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`;

test('GD-35 auto-discovers editor.js, optional style.css, and optional view.js without explicit asset declarations', (t) => {
  const { blocks } = createTempBlocks(t);
  const minimalFolder = addRawBlock(
    blocks,
    'minimal',
    {
      apiVersion: 3,
      name: 'demo/minimal',
      title: 'Minimal',
      category: 'text',
      gutendocs: { version: 1, directive: 'minimal', render: {} },
    },
    { 'editor.js': '// minimal editor\n' },
  );
  const fullFolder = addRawBlock(
    blocks,
    'full',
    {
      apiVersion: 3,
      name: 'demo/full',
      title: 'Full',
      category: 'design',
      gutendocs: { version: 1, directive: 'full', render: { tag: 'aside' } },
    },
    {
      'editor.js': '// full editor\n',
      'style.css': '.wp-block-demo-full { padding: 4px; }\n',
      'view.js': '// full view\n',
    },
  );

  const registry = discoverBlocks({ blocks });
  const minimal = registry.blocks.get('demo/minimal');
  assert.equal(minimal.files.editorScript, join(minimalFolder, 'editor.js'));
  assert.equal(minimal.files.style, undefined);
  assert.equal(minimal.files.viewScript, undefined);
  assert.equal(minimal.metadata.editorScript, 'file:./editor.js');
  assert.equal(Object.hasOwn(minimal.metadata, 'style'), false);
  assert.equal(Object.hasOwn(minimal.metadata, 'viewScript'), false);
  assert.equal(Object.hasOwn(minimal.metadata, 'gutendocs'), false);

  const full = registry.blocks.get('demo/full');
  assert.equal(full.files.editorScript, join(fullFolder, 'editor.js'));
  assert.equal(full.files.style, join(fullFolder, 'style.css'));
  assert.equal(full.files.viewScript, join(fullFolder, 'view.js'));
  assert.equal(full.metadata.editorScript, 'file:./editor.js');
  assert.equal(full.metadata.style, 'file:./style.css');
  assert.equal(full.metadata.viewScript, 'file:./view.js');
});

test('GD-35 respects explicit nested scalar/array paths, declaration order, partial overrides, and [] opt-outs', (t) => {
  const { blocks } = createTempBlocks(t);
  const overrideDir = addRawBlock(
    blocks,
    'override',
    {
      apiVersion: 3,
      name: 'demo/override',
      title: 'Override',
      category: 'design',
      editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
      style: ['file:./css/base.css', 'file:./css/theme.css'],
      viewScript: [],
      gutendocs: { version: 1, directive: 'override', render: {} },
    },
    {
      'editor.js': '// ignored default editor\n',
      'style.css': '/* ignored default style */\n',
      'view.js': '// opted-out default view\n',
      'js/helpers.js': '// helpers\n',
      'js/edit.js': '// edit\n',
      'css/base.css': '/* base */\n',
      'css/theme.css': '/* theme */\n',
    },
  );
  const partialDir = addRawBlock(
    blocks,
    'partial',
    {
      apiVersion: 3,
      name: 'demo/partial',
      title: 'Partial',
      category: 'design',
      style: 'file:./custom.css',
      gutendocs: { version: 1, directive: 'partial', render: {} },
    },
    {
      'editor.js': '// auto editor\n',
      'style.css': '/* ignored default */\n',
      'custom.css': '/* explicit */\n',
      'view.js': '// auto view\n',
    },
  );
  const optStyleDir = addRawBlock(
    blocks,
    'optstyle',
    {
      apiVersion: 3,
      name: 'demo/optstyle',
      title: 'Opt Style',
      category: 'design',
      style: [],
    },
    {
      'editor.js': '// auto editor\n',
      'style.css': '/* opted-out */\n',
      'view.js': '// auto view\n',
    },
  );

  const registry = discoverBlocks({ blocks });

  const ov = registry.blocks.get('demo/override');
  assert.deepEqual(ov.files.editorScript, [
    join(overrideDir, 'js', 'helpers.js'),
    join(overrideDir, 'js', 'edit.js'),
  ]);
  assert.deepEqual(ov.files.style, [
    join(overrideDir, 'css', 'base.css'),
    join(overrideDir, 'css', 'theme.css'),
  ]);
  assert.equal(ov.files.viewScript, undefined);
  assert.deepEqual(ov.metadata.editorScript, ['file:./js/helpers.js', 'file:./js/edit.js']);
  assert.deepEqual(ov.metadata.style, ['file:./css/base.css', 'file:./css/theme.css']);
  assert.deepEqual(ov.metadata.viewScript, []);

  const pa = registry.blocks.get('demo/partial');
  assert.equal(pa.files.editorScript, join(partialDir, 'editor.js'));
  assert.equal(pa.files.style, join(partialDir, 'custom.css'));
  assert.equal(pa.files.viewScript, join(partialDir, 'view.js'));
  assert.equal(pa.metadata.style, 'file:./custom.css');

  const osBlock = registry.blocks.get('demo/optstyle');
  assert.equal(osBlock.files.editorScript, join(optStyleDir, 'editor.js'));
  assert.equal(osBlock.files.style, undefined);
  assert.equal(osBlock.files.viewScript, join(optStyleDir, 'view.js'));
  assert.deepEqual(osBlock.metadata.style, []);
});

test('GD-35 rejects missing editor.js, directory at conventional asset name, empty editorScript, duplicates, noncanonical paths, case mismatch, hidden segments, escapes, symlinks, PHP, unsupported fields, and misplaced root mapping keys', (t) => {
  const base = { apiVersion: 3, name: 'demo/check', title: 'Check', category: 'text' };
  const baseFiles = { 'editor.js': '// ed\n', 'style.css': '/* s */\n', 'view.js': '// v\n' };

  const errorCases = [
    ['missing editor.js when omitted', base, { 'style.css': '/* s */\n' }, [/block\.json/, /missing asset for "editorScript"/, /editor\.js/, /Create "editor\.js"/]],
    ['empty editorScript array', { ...base, editorScript: [] }, baseFiles, [/block\.json/, /invalid "editorScript"/, /empty array is not allowed/]],
    ['missing declared array asset', { ...base, style: ['file:./style.css', 'file:./missing.css'] }, baseFiles, [/block\.json/, /missing asset referenced by "style\[1\]"/, /file:\.\/missing\.css/, /Create "missing\.css"/]],
    ['null editorScript', { ...base, editorScript: null }, baseFiles, [/block\.json/, /invalid "editorScript"/, /expected a string or array/]],
    ['boolean style', { ...base, style: true }, baseFiles, [/block\.json/, /invalid "style"/, /expected a string or array/]],
    ['number viewScript', { ...base, viewScript: 42 }, baseFiles, [/block\.json/, /invalid "viewScript"/, /expected a string or array/]],
    ['nested array in style', { ...base, style: [['file:./style.css']] }, baseFiles, [/block\.json/, /invalid "style\[0\]"/, /expected a non-empty "file:\.\/\.\.\.\.css" string/]],
    ['blank string asset', { ...base, style: '   ' }, baseFiles, [/block\.json/, /invalid "style"/, /expected a non-empty "file:\.\/\.\.\.\.css" string/]],
    ['wrong extension .css in editorScript', { ...base, editorScript: 'file:./style.css' }, baseFiles, [/block\.json/, /invalid "editorScript"/, /file:\.\/style\.css/, /must end with "\.js"/]],
    ['wrong extension .js in style', { ...base, style: 'file:./editor.js' }, baseFiles, [/block\.json/, /invalid "style"/, /file:\.\/editor\.js/, /must end with "\.css"/]],
    ['wrong extension .mjs in viewScript', { ...base, viewScript: 'file:./view.mjs' }, { ...baseFiles, 'view.mjs': '' }, [/block\.json/, /invalid "viewScript"/, /file:\.\/view\.mjs/, /must end with "\.js"/]],
    ['exact duplicate inside array', { ...base, style: ['file:./style.css', 'file:./style.css'] }, baseFiles, [/block\.json/, /duplicate asset "file:\.\/style\.css"/i, /"style\[0\]"/, /"style\[1\]"/, /at most once/]],
    ['cross-field duplicate auto editor.js vs viewScript', { ...base, viewScript: 'file:./editor.js' }, baseFiles, [/block\.json/, /duplicate asset "file:\.\/editor\.js"/i, /"editorScript" \(auto-discovered "file:\.\/editor\.js"\)/, /"viewScript" \("file:\.\/editor\.js"\)/]],
    ['noncanonical file:././style.css', { ...base, style: 'file:././style.css' }, baseFiles, [/block\.json/, /invalid "style"/, /file:\.\/\.\/style\.css/, /disallowed traversal or noncanonical segment "\."/, /without dot-prefixed segments/]],
    ['noncanonical file:./js/./a.js', { ...base, viewScript: 'file:./js/./a.js' }, { ...baseFiles, 'js/a.js': '' }, [/block\.json/, /invalid "viewScript"/, /file:\.\/js\/\.\/a\.js/, /disallowed traversal or noncanonical segment "\."/]],
    ['noncanonical in-block traversal file:./js/../editor.js', { ...base, editorScript: 'file:./js/../editor.js' }, { ...baseFiles, 'js/x.js': '' }, [/block\.json/, /invalid "editorScript"/, /file:\.\/js\/\.\.\/editor\.js/, /disallowed traversal or noncanonical segment "\.\."/]],
    ['double slash file:./js//a.js', { ...base, viewScript: 'file:./js//a.js' }, { ...baseFiles, 'js/a.js': '' }, [/block\.json/, /invalid "viewScript"/, /file:\.\/js\/\/a\.js/, /empty path segment/]],
    ['case mismatch file:./Style.css', { ...base, style: 'file:./Style.css' }, baseFiles, [/block\.json/, /invalid "style"/, /file:\.\/Style\.css/, /exact on-disk spelling \("style\.css" vs "Style\.css"\)/, /exact on-disk casing \("style\.css"\)/]],
    ['hidden dot directory file:./.assets/editor.js', { ...base, editorScript: 'file:./.assets/editor.js' }, { ...baseFiles, '.assets/editor.js': '' }, [/block\.json/, /invalid "editorScript"/, /file:\.\/\.assets\/editor\.js/, /hidden dot-prefixed segment "\.assets"/]],
    ['hidden dot filename file:./.style.css', { ...base, style: 'file:./.style.css' }, { ...baseFiles, '.style.css': '' }, [/block\.json/, /invalid "style"/, /file:\.\/\.style\.css/, /hidden dot-prefixed segment "\.style\.css"/]],
    ['escape file:./../outside.js', { ...base, viewScript: 'file:./../outside.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /file:\.\/\.\.\/outside\.js/, /disallowed traversal or noncanonical segment "\.\."/]],
    ['escape file:../outside.js', { ...base, viewScript: 'file:../outside.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /file:\.\.\/outside\.js/, /escapes the block folder/]],
    ['backslash separator', { ...base, editorScript: 'file:./js\\editor.js' }, baseFiles, [/block\.json/, /invalid "editorScript"/, /forward slashes instead of backslashes/]],
    ['absolute path file:/etc/passwd', { ...base, editorScript: 'file:/etc/passwd' }, baseFiles, [/block\.json/, /invalid "editorScript"/, /absolute path "file:\/etc\/passwd" is not allowed/]],
    ['bare handle', { ...base, editorScript: 'my-handle' }, baseFiles, [/block\.json/, /invalid "editorScript"/, /asset path "my-handle" must start with "file:\.\/"/]],
    ['remote URL', { ...base, viewScript: 'https://example.com/view.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /remote URL "https:\/\/example\.com\/view\.js" is not allowed/]],
    ['protocol-relative URL', { ...base, viewScript: '//cdn.example.com/view.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /remote URL "\/\/cdn\.example\.com\/view\.js" is not allowed/]],
    ['percent escape', { ...base, viewScript: 'file:./%2e%2e/a.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /file:\.\/%2e%2e\/a\.js/, /must not contain queries, fragments, percent-escapes, or colons/]],
    ['query string', { ...base, viewScript: 'file:./view.js?v=1' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /file:\.\/view\.js\?v=1/, /must not contain queries, fragments, percent-escapes, or colons/]],
    ['fragment', { ...base, viewScript: 'file:./view.js#top' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /file:\.\/view\.js#top/, /must not contain queries, fragments, percent-escapes, or colons/]],
    ['control char', { ...base, viewScript: 'file:./view\u0007.js' }, baseFiles, [/block\.json/, /invalid "viewScript"/, /contains control characters/]],
    ['root render string', { ...base, render: 'file:./render.php' }, baseFiles, [/block\.json/, /unsupported resource render/, /gutendocs\.render/]],
    ['root render empty string', { ...base, render: '' }, baseFiles, [/block\.json/, /unsupported resource render/, /gutendocs\.render/]],
    ['root render null', { ...base, render: null }, baseFiles, [/block\.json/, /unsupported resource render/, /gutendocs\.render/]],
    ['root script empty array', { ...base, script: [] }, baseFiles, [/block\.json/, /unsupported resource script/, /editorScript, style, and viewScript/]],
    ['root editorStyle null', { ...base, editorStyle: null }, baseFiles, [/block\.json/, /unsupported resource editorStyle/, /editorScript, style, and viewScript/]],
    ['root viewStyle', { ...base, viewStyle: 'file:./style.css' }, baseFiles, [/block\.json/, /unsupported resource viewStyle/, /editorScript, style, and viewScript/]],
    ['root viewScriptModule', { ...base, viewScriptModule: 'file:./view.js' }, baseFiles, [/block\.json/, /unsupported resource viewScriptModule/, /editorScript, style, and viewScript/]],
    ['non-array variations string', { ...base, variations: 'file:./variations.php' }, baseFiles, [/block\.json/, /unsupported resource variations/, /inline JSON array/]],
    ['non-array variations null', { ...base, variations: null }, baseFiles, [/block\.json/, /unsupported resource variations/, /inline JSON array/]],
    ['flattened root directive', { ...base, directive: 'hint' }, baseFiles, [/block\.json/, /invalid "directive"/, /misplaced mapping key at root/, /"gutendocs\.directive"/]],
    ['flattened root directive empty string', { ...base, directive: '' }, baseFiles, [/block\.json/, /invalid "directive"/, /misplaced mapping key at root/, /"gutendocs\.directive"/]],
    ['flattened root aliases empty array', { ...base, aliases: [] }, baseFiles, [/block\.json/, /invalid "aliases"/, /misplaced mapping key at root/, /"gutendocs\.aliases"/]],
    ['flattened root aliasAttribute null', { ...base, aliasAttribute: null }, baseFiles, [/block\.json/, /invalid "aliasAttribute"/, /misplaced mapping key at root/, /"gutendocs\.aliasAttribute"/]],
    ['flattened root required', { ...base, required: ['title'] }, baseFiles, [/block\.json/, /invalid "required"/, /misplaced mapping key at root/, /"gutendocs\.required"/]],
  ];

  for (const [label, manifest, files, patterns] of errorCases) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'case', manifest, files);
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        for (const pattern of patterns) {
          assert.match(err.message, pattern, `${label}: expected error matching ${pattern}, got: ${err.message}`);
        }
        return true;
      },
      label,
    );
  }

  // Directory occupying any conventional filename (editor.js, style.css, view.js) fails discovery.
  for (const [assetDirName, fieldName, otherFiles] of [
    ['editor.js', 'editorScript', {}],
    ['style.css', 'style', { 'editor.js': '// ed\n' }],
    ['view.js', 'viewScript', { 'editor.js': '// ed\n' }],
  ]) {
    const { blocks } = createTempBlocks(t);
    const dir = addRawBlock(blocks, 'dir-asset', base, otherFiles);
    mkdirSync(join(dir, assetDirName));
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, new RegExp(`invalid "${fieldName}".*not a regular file`), assetDirName);
        assert.match(err.message, new RegExp(assetDirName.replace('.', '\\.')), assetDirName);
        return true;
      },
      `directory at ${assetDirName}`,
    );
  }

  // Unused .asset.php file fails PHP boundary check.
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'asset-php', base, { ...baseFiles, 'editor.asset.php': '<?php return [];' });
    assert.throws(() => discoverBlocks({ blocks }), /plugins\//);
  }

  // Valid inline variations array passes discovery.
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'with-vars',
      { ...base, variations: [{ name: 'alt', title: 'Alt' }] },
      baseFiles,
    );
    const reg = discoverBlocks({ blocks });
    assert.deepEqual(reg.blocks.get('demo/check').metadata.variations, [{ name: 'alt', title: 'Alt' }]);
  }

  // Complete symlink matrix: dangling link, blocks root, block dir, intermediate subdir, block.json, gutendocs.json.
  {
    const { blocks } = createTempBlocks(t);
    const dir = addRawBlock(blocks, 'dangling', base, baseFiles);
    symlinkSync('/nonexistent/gd35-target.js', join(dir, 'extra.js'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic links are not allowed/, 'dangling symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'real', base, baseFiles);
    const linkedRoot = join(root, 'linked-blocks');
    symlinkSync(blocks, linkedRoot);
    assert.throws(() => discoverBlocks({ blocks: linkedRoot }), /symbolic links are not allowed/, 'blocks root symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const realBlock = join(root, 'real-block');
    mkdirSync(realBlock, { recursive: true });
    writeFileSync(join(realBlock, 'block.json'), JSON.stringify(base));
    writeFileSync(join(realBlock, 'editor.js'), '// ed\n');
    symlinkSync(realBlock, join(blocks, 'linked'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic links are not allowed/, 'block dir symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const realSubdir = join(root, 'outside-js');
    mkdirSync(realSubdir, { recursive: true });
    writeFileSync(join(realSubdir, 'edit.js'), '// outside\n');
    const dir = addRawBlock(blocks, 'sublink', { ...base, editorScript: 'file:./js/edit.js' }, {});
    symlinkSync(realSubdir, join(dir, 'js'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic links are not allowed/, 'intermediate subdir symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const outsideManifest = join(root, 'outside-block.json');
    writeFileSync(outsideManifest, JSON.stringify(base));
    const dir = join(blocks, 'manifest-link');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'editor.js'), '// ed\n');
    symlinkSync(outsideManifest, join(dir, 'block.json'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic links are not allowed/, 'block.json symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const outsideSidecar = join(root, 'outside-gutendocs.json');
    writeFileSync(outsideSidecar, JSON.stringify({ version: 1, directive: 'check' }));
    const dir = addRawBlock(blocks, 'sidecar-link', base, baseFiles);
    symlinkSync(outsideSidecar, join(dir, 'gutendocs.json'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic links are not allowed/, 'gutendocs.json symlink');
  }

  // Flattened WordPress asset handle collision (a-b/c vs a/b-c).
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'first', { apiVersion: 3, name: 'a-b/c', title: 'First', category: 'text' }, baseFiles);
    addRawBlock(blocks, 'second', { apiVersion: 3, name: 'a/b-c', title: 'Second', category: 'text' }, baseFiles);
    assert.throws(() => discoverBlocks({ blocks }), /handle|a-b\/c.*a\/b-c|a\/b-c.*a-b\/c/i);
  }
});

test('GD-35 detects inline+sidecar conflicts before sidecar parse and enforces source-aware errors and warnings', (t) => {
  const base = {
    apiVersion: 3,
    name: 'demo/conflict',
    title: 'Conflict',
    category: 'text',
    attributes: { title: { type: 'string' }, _bad: { type: 'string' } },
  };
  const files = { 'editor.js': DEFAULT_HINT_EDITOR };

  // Presence conflict fires for every inline value, including identical, {}, null, false, [], and malformed sidecar.
  for (const [label, inlineValue, sidecarText] of [
    ['identical mapping', { version: 1, directive: 'conflict' }, JSON.stringify({ version: 1, directive: 'conflict' })],
    ['divergent mapping', { version: 1, directive: 'one' }, JSON.stringify({ version: 1, directive: 'two' })],
    ['empty object', {}, JSON.stringify({ version: 1, directive: 'conflict' })],
    ['null value', null, JSON.stringify({ version: 1, directive: 'conflict' })],
    ['false value', false, JSON.stringify({ version: 1, directive: 'conflict' })],
    ['array value', [], JSON.stringify({ version: 1, directive: 'conflict' })],
    ['malformed sidecar JSON', { version: 1, directive: 'conflict' }, '{ not json'],
  ]) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'conflict', { ...base, gutendocs: inlineValue }, { ...files, 'gutendocs.json': sidecarText });
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, /block\.json/, label);
        assert.match(err.message, /gutendocs\.json/, label);
        assert.match(err.message, /gutendocs/, label);
        assert.match(err.message, /demo\/conflict/, label);
        return true;
      },
      label,
    );
  }

  // Inline-only edge cases without sidecar.
  for (const [label, inlineValue, fieldRe] of [
    ['inline null', null, /gutendocs/],
    ['inline array', [], /gutendocs/],
    ['inline empty object', {}, /gutendocs\.version/],
  ]) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'inline-only', { ...base, gutendocs: inlineValue }, files);
    assert.throws(() => discoverBlocks({ blocks }), fieldRe, label);
  }

  // Attribute declaration error attributes to block.json and points remedy at gutendocs.render.data (never delete block.json).
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'inline-attr',
      {
        ...base,
        gutendocs: { version: 1, directive: 'inline-attr' },
      },
      files,
    );
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, /block\.json/);
        assert.match(err.message, /attributes\._bad/);
        assert.match(err.message, /gutendocs\.render\.data/);
        assert.doesNotMatch(err.message, /remove .*block\.json/i);
        return true;
      },
    );
  }

  // Inline warnings reference block.json + gutendocs.render and avoid assuming editor.js when custom editorScript is set.
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'inline-warn',
      {
        apiVersion: 3,
        name: 'demo/inline-warn',
        title: 'Inline Warn',
        category: 'text',
        editorScript: 'file:./js/custom-edit.js',
        attributes: { title: { type: 'string' } },
        gutendocs: { version: 1, directive: 'inline-warn' },
      },
      { 'js/custom-edit.js': DEFAULT_HINT_EDITOR },
    );
    const registry = discoverBlocks({ blocks });

    const defaultDoc = parseDocument(
      Buffer.from('---\ntitle: Warn\n---\n:::inline-warn {"title":"Hi"}\nBody\n:::\n'),
      { path: 'docs/pages/w.md', ...registry },
    );
    const defaultRes = renderWithWarnings(defaultDoc, registry, 'docs/pages/w.md');
    assert.equal(defaultRes.warnings.length, 1);
    assert.match(defaultRes.warnings[0].message, /block\.json/);
    assert.match(defaultRes.warnings[0].message, /gutendocs\.render/);
    assert.doesNotMatch(defaultRes.warnings[0].message, /gutendocs\.json/);
    assert.doesNotMatch(defaultRes.warnings[0].message, /editor\.js/);

    const wrappedDoc = parseDocument(
      Buffer.from('---\ntitle: Wrap\n---\n<!-- wp:demo/inline-warn {"title":"Hi"} --><aside>Raw</aside><!-- /wp:demo/inline-warn -->\n'),
      { path: 'docs/pages/wrap.md', ...registry },
    );
    const wrappedRes = renderWithWarnings(wrappedDoc, registry, 'docs/pages/wrap.md');
    assert.equal(wrappedRes.warnings.length, 1);
    assert.match(wrappedRes.warnings[0].message, /block\.json/);
    assert.match(wrappedRes.warnings[0].message, /gutendocs\.render/);
    assert.doesNotMatch(wrappedRes.warnings[0].message, /gutendocs\.json/);
  }

  // Conflict precedence: filesystem inspection (symlinked sidecar, PHP file) and malformed block.json
  // fail before inline+sidecar conflict detection.
  {
    const { root, blocks } = createTempBlocks(t);
    const outsideSidecar = join(root, 'outside-conflict.json');
    writeFileSync(outsideSidecar, JSON.stringify({ version: 1, directive: 'conflict' }));
    const dir = addRawBlock(
      blocks,
      'symlink-sidecar',
      { ...base, gutendocs: { version: 1, directive: 'conflict' } },
      files,
    );
    symlinkSync(outsideSidecar, join(dir, 'gutendocs.json'));
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, /symbolic links are not allowed/);
        assert.doesNotMatch(err.message, /defines "gutendocs" in block\.json alongside/);
        return true;
      },
      'symlinked sidecar must fail before conflict check',
    );
  }
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'php-conflict',
      { ...base, gutendocs: { version: 1, directive: 'conflict' } },
      { ...files, 'gutendocs.json': JSON.stringify({ version: 1, directive: 'conflict' }), 'helper.php': '<?php\n' },
    );
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, /PHP belongs in plugins\//);
        assert.doesNotMatch(err.message, /defines "gutendocs" in block\.json alongside/);
        return true;
      },
      'PHP file must fail before conflict check',
    );
  }
  {
    const { blocks } = createTempBlocks(t);
    const dir = join(blocks, 'malformed-manifest');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'block.json'), '{ invalid json');
    writeFileSync(join(dir, 'editor.js'), DEFAULT_HINT_EDITOR);
    writeFileSync(join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, directive: 'conflict' }));
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.match(err.message, /block\.json/);
        assert.doesNotMatch(err.message, /defines "gutendocs" in block\.json alongside/);
        return true;
      },
      'malformed block.json must fail JSON parse before conflict check',
    );
  }
});

test('GD-35 inline diagnostics cover source attributes, mapping subfields, duplicate directive slugs, and standalone buildDirectives', (t) => {
  const base = {
    apiVersion: 3,
    name: 'demo/inline-diag',
    title: 'Inline Diag',
    category: 'text',
    attributes: {
      title: { type: 'string' },
      tone: { type: 'string', enum: ['ok'] },
      count: { type: 'number' },
    },
  };
  const files = { 'editor.js': DEFAULT_HINT_EDITOR };

  // Inline "source" attribute error cites block.json, attributes.body, and gutendocs removal remedy.
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'inline-source',
      {
        ...base,
        attributes: { body: { type: 'string', source: 'html' } },
        gutendocs: { version: 1, directive: 'sourced' },
      },
      files,
    );
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.ok(err.file?.endsWith('block.json'), `expected block.json file, got ${err.file}`);
        assert.equal(err.field, 'attributes.body');
        assert.match(err.message, /attributes\.body/);
        assert.match(err.message, /declares "source"/);
        assert.match(err.message, /remove "gutendocs" from block\.json for a markup-only block/i);
        assert.doesNotMatch(err.message, /gutendocs\.json/);
        return true;
      },
    );
  }

  // Inline subfield validation errors cite block.json and exact gutendocs.* field.
  for (const [label, gutendocs, expectedField, detailRe] of [
    ['directive slug', { version: 1, directive: 'Bad Slug' }, 'gutendocs.directive', /invalid directive slug/],
    ['aliases slug', { version: 1, directive: 'ok', aliases: ['UPPER'] }, 'gutendocs.aliases', /invalid directive alias/],
    ['undeclared aliasAttribute', { version: 1, directive: 'ok', aliasAttribute: 'missing' }, 'gutendocs.aliasAttribute', /is not declared in block\.json/],
    ['enum-rejecting aliasAttribute', { version: 1, directive: 'ok', aliases: ['other'], aliasAttribute: 'tone' }, 'gutendocs.aliasAttribute', /does not accept directive slug "other"/],
    ['undeclared required attr', { version: 1, directive: 'ok', required: ['nope'] }, 'gutendocs.required', /is not declared in block\.json/],
    ['invalid render.className', { version: 1, directive: 'ok', render: { className: '1bad' } }, 'gutendocs.render.className', /invalid CSS class token/],
    ['undeclared render.text.attribute', { version: 1, directive: 'ok', render: { text: { tag: 'strong', attribute: 'missing' } } }, 'gutendocs.render.text.attribute', /is not declared in block\.json/],
    ['non-string render.text.attribute', { version: 1, directive: 'ok', render: { text: { tag: 'strong', attribute: 'count' } } }, 'gutendocs.render.text.attribute', /must declare "type": "string"/],
  ]) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'sub', { ...base, gutendocs }, files);
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.ok(err.file?.endsWith('block.json'), `${label}: ${err.file}`);
        assert.equal(err.field, expectedField, label);
        assert.match(err.message, /block\.json/, label);
        assert.match(err.message, new RegExp(expectedField.replace(/\./g, '\\.')), label);
        assert.match(err.message, detailRe, label);
        assert.doesNotMatch(err.message, /gutendocs\.json/, label);
        return true;
      },
      label,
    );
  }

  // Duplicate directive slugs across inline-vs-inline, sidecar-vs-inline, inline-vs-sidecar, and inline-vs-builtin.
  const makeBlockJson = (name, extra = {}) => ({
    apiVersion: 3,
    name,
    title: name,
    category: 'text',
    ...extra,
  });
  for (const [label, setup, expectedFileSuffix, expectedField, ownerRe, forbiddenRe] of [
    [
      'inline vs inline directive collision',
      (blocks) => {
        addRawBlock(blocks, 'alpha', makeBlockJson('demo/alpha', { gutendocs: { version: 1, directive: 'shared' } }), files);
        addRawBlock(blocks, 'beta', makeBlockJson('demo/beta', { gutendocs: { version: 1, directive: 'shared' } }), files);
      },
      join('beta', 'block.json'),
      'gutendocs.directive',
      /already registered by "demo\/alpha"/,
      /gutendocs\.json/,
    ],
    [
      'inline vs inline alias collision',
      (blocks) => {
        addRawBlock(blocks, 'alpha', makeBlockJson('demo/alpha', { gutendocs: { version: 1, directive: 'shared' } }), files);
        addRawBlock(blocks, 'beta', makeBlockJson('demo/beta', { gutendocs: { version: 1, directive: 'other', aliases: ['shared'] } }), files);
      },
      join('beta', 'block.json'),
      'gutendocs.aliases',
      /already registered by "demo\/alpha"/,
      /gutendocs\.json/,
    ],
    [
      'sidecar vs inline collision (inline later)',
      (blocks) => {
        addRawBlock(blocks, 'alpha', makeBlockJson('demo/alpha'), { ...files, 'gutendocs.json': JSON.stringify({ version: 1, directive: 'shared' }) });
        addRawBlock(blocks, 'beta', makeBlockJson('demo/beta', { gutendocs: { version: 1, directive: 'shared' } }), files);
      },
      join('beta', 'block.json'),
      'gutendocs.directive',
      /already registered by "demo\/alpha"/,
      /gutendocs\.json/,
    ],
    [
      'inline vs sidecar collision (sidecar later)',
      (blocks) => {
        addRawBlock(blocks, 'alpha', makeBlockJson('demo/alpha', { gutendocs: { version: 1, directive: 'shared' } }), files);
        addRawBlock(blocks, 'beta', makeBlockJson('demo/beta'), { ...files, 'gutendocs.json': JSON.stringify({ version: 1, directive: 'shared' }) });
      },
      join('beta', 'gutendocs.json'),
      'directive',
      /already registered by "demo\/alpha"/,
      /gutendocs\.directive/,
    ],
    [
      'inline vs builtin collision',
      (blocks) => {
        addRawBlock(blocks, 'builtin-clash', makeBlockJson('demo/builtin-clash', { gutendocs: { version: 1, directive: 'note' } }), files);
      },
      join('builtin-clash', 'block.json'),
      'gutendocs.directive',
      /already registered by "gutendocs\/callout"/,
      /gutendocs\.json/,
    ],
  ]) {
    const { blocks } = createTempBlocks(t);
    setup(blocks);
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => {
        assert.ok(err.file?.endsWith(expectedFileSuffix), `${label}: expected file ending with ${expectedFileSuffix}, got ${err.file}`);
        assert.equal(err.field, expectedField, label);
        assert.match(err.message, ownerRe, label);
        assert.doesNotMatch(err.message, forbiddenRe, label);
        return true;
      },
      label,
    );
  }

  // Standalone buildDirectives() with uncached synthetic inline entries.
  {
    const synthetic = new Map([
      [
        'demo/standalone',
        {
          name: 'demo/standalone',
          directory: '/tmp/standalone',
          metadata: { attributes: { tone: { type: 'string', enum: ['alpha', 'beta'] } } },
          mapping: { version: 1, directive: 'alpha', aliases: ['beta'], aliasAttribute: 'tone' },
          mappingSource: 'inline',
          mappingFile: '/tmp/standalone/block.json',
        },
      ],
    ]);
    const directives = buildDirectives(synthetic);
    assert.deepEqual(directives.get('alpha').defaults, { tone: 'alpha' });
    assert.deepEqual(directives.get('beta').defaults, { tone: 'beta' });
    assert.equal(directives.get('alpha').validate({ tone: 'alpha' }), true);
    assert.equal(directives.get('alpha').validate({ tone: 'gamma' }), false);
  }
  {
    const invalidSynthetic = new Map([
      [
        'demo/standalone-bad',
        {
          name: 'demo/standalone-bad',
          directory: '/tmp/standalone',
          metadata: { attributes: {} },
          mapping: { version: 2, directive: 'alpha' },
          mappingSource: 'inline',
          mappingFile: '/tmp/standalone/block.json',
        },
      ],
    ]);
    assert.throws(
      () => buildDirectives(invalidSynthetic),
      (err) => {
        assert.equal(err.file, '/tmp/standalone/block.json');
        assert.equal(err.field, 'gutendocs.version');
        assert.match(err.message, /block\.json/);
        assert.match(err.message, /gutendocs\.version/);
        assert.doesNotMatch(err.message, /gutendocs\.json/);
        return true;
      },
    );
  }
});

test('GD-35 PM Condition 4: migrated one-file block matches legacy two-file directive, render plan, HTML, and byte-preserved edits', (t) => {
  const legacyEnv = createTempBlocks(t);
  const inlineEnv = createTempBlocks(t);
  const assets = {
    'editor.js': DEFAULT_HINT_EDITOR,
    'style.css': '.gd-install-option { border: 1px solid #ccc; }\n',
    'view.js': 'document.documentElement.dataset.gdInstallOption = "1";\n',
  };

  addRawBlock(
    legacyEnv.blocks,
    'install-option',
    {
      $schema: 'https://schemas.wp.org/trunk/block.json',
      apiVersion: 3,
      name: 'gutendocs/install-option',
      version: '1.0.0',
      title: 'Install Option',
      category: 'design',
      icon: 'download',
      attributes: {
        slug: { type: 'string', enum: ['macos', 'linux', 'windows'] },
        title: { type: 'string' },
      },
      supports: { html: false, customClassName: false },
      editorScript: 'file:./editor.js',
      style: 'file:./style.css',
      viewScript: 'file:./view.js',
    },
    {
      ...assets,
      'gutendocs.json': JSON.stringify({
        version: 1,
        directive: 'install-option',
        required: ['slug', 'title'],
        render: {
          tag: 'section',
          className: 'gd-install-option',
          text: { tag: 'h3', attribute: 'title' },
          data: { os: 'slug' },
        },
      }),
    },
  );

  addRawBlock(
    inlineEnv.blocks,
    'install-option',
    {
      apiVersion: 3,
      name: 'gutendocs/install-option',
      version: '1.0.0',
      title: 'Install Option',
      category: 'design',
      icon: 'download',
      attributes: {
        slug: { type: 'string', enum: ['macos', 'linux', 'windows'] },
        title: { type: 'string' },
      },
      supports: { html: false, customClassName: false },
      gutendocs: {
        version: 1,
        directive: 'install-option',
        required: ['slug', 'title'],
        render: {
          tag: 'section',
          className: 'gd-install-option',
          text: { tag: 'h3', attribute: 'title' },
          data: { os: 'slug' },
        },
      },
    },
    assets,
  );

  const legacyReg = discoverBlocks({ blocks: legacyEnv.blocks });
  const inlineReg = discoverBlocks({ blocks: inlineEnv.blocks });

  const legacyBlock = legacyReg.blocks.get('gutendocs/install-option');
  const inlineBlock = inlineReg.blocks.get('gutendocs/install-option');

  assert.deepEqual(inlineBlock.metadata, legacyBlock.metadata);
  assert.deepEqual(inlineBlock.renderPlan, legacyBlock.renderPlan);
  assert.equal(inlineReg.directives.has('install-option'), true);
  assert.equal(legacyReg.directives.has('install-option'), true);

  const md = [
    '---',
    'title: Install',
    '---',
    '',
    'Untouched **intro** with `code`.',
    '',
    ':::install-option {"slug":"macos","title":"macOS"}',
    'Run the installer.',
    ':::',
    '',
  ].join('\n');

  const legacyDoc = parseDocument(Buffer.from(md), { path: 'docs/pages/install.md', ...legacyReg });
  const inlineDoc = parseDocument(Buffer.from(md), { path: 'docs/pages/install.md', ...inlineReg });
  assert.equal(inlineDoc.postContent, legacyDoc.postContent);

  const legacyBuild = renderWithWarnings(legacyDoc, legacyReg, 'docs/pages/install.md');
  const inlineBuild = renderWithWarnings(inlineDoc, inlineReg, 'docs/pages/install.md');
  assert.deepEqual(inlineBuild.warnings, []);
  assert.deepEqual(legacyBuild.warnings, []);
  assert.equal(inlineBuild.html, legacyBuild.html);

  const edited = serializeDocument(inlineDoc, {
    postContent: inlineDoc.postContent.replace('Run the installer.', 'Run the updated installer.'),
  }).toString();
  assert.equal(edited, md.replace('Run the installer.', 'Run the updated installer.'));
});

test('GD-50 minimal project block with defaulted optional mapping fields exposes §7 Block shape and stages cleanly', (t) => {
  const { root, blocks } = createTempBlocks(t);
  const folder = addRawBlock(
    blocks,
    'callout-mini',
    {
      apiVersion: 3,
      name: 'demo/callout-mini',
      title: 'Mini Callout',
      category: 'text',
      attributes: { label: { type: 'string', default: 'Info' } },
      gutendocs: { version: 1, directive: 'mini' },
    },
    {
      'editor.js': DEFAULT_HINT_EDITOR,
      'style.css': '.wp-block-demo-callout-mini { padding: 4px; }\n',
    },
  );
  const reg = discoverBlocks({ blocks });
  const blk = reg.blocks.get('demo/callout-mini');
  assert.ok(blk);
  assert.equal(blk.name, 'demo/callout-mini');
  assert.equal(blk.slug, 'callout-mini');
  assert.equal(blk.directory, folder);
  assert.equal(blk.builtin, false);
  assert.equal(blk.metadata.editorScript, 'file:./editor.js');
  assert.equal(blk.metadata.style, 'file:./style.css');
  assert.equal(Object.hasOwn(blk.metadata, 'gutendocs'), false);
  assert.equal(blk.renderPlan.tag, 'div');
  assert.equal(blk.renderPlan.classAttr, 'wp-block-demo-callout-mini');
  assert.deepEqual({ ...blk.resolveAttributes({}).attrs }, { label: 'Info' });
  assert.equal(reg.directives.get('mini').name, 'demo/callout-mini');

  const doc = parseDocument(Buffer.from('---\ntitle: Mini\n---\n:::mini\nHello.\n:::\n'), { path: 'docs/pages/m.md', ...reg });
  const { html } = renderWithWarnings(doc, reg, 'docs/pages/m.md');
  assert.match(html, /<div class="wp-block-demo-callout-mini" data-label="Info">/);
  assert.equal(serializeDocument(doc).toString('utf8'), '---\ntitle: Mini\n---\n:::mini\nHello.\n:::\n');
});
