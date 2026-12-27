import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDirectives, discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const BUNDLED_BLOCKS_DIR = join(REPO_ROOT, 'src', 'blocks');
const CORE_LAYOUT_DIRECTIVES = ['group', 'columns', 'column', 'buttons', 'button'];

const DEFAULT_EDITOR_JS = (name) => `wp.blocks.registerBlockType(${JSON.stringify(name)}, {
  edit: () => wp.element.createElement(wp.blockEditor.InnerBlocks),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`;

function createTempBlocks(t) {
  const root = mkdtempSync(join(tmpdir(), 'gd-blocks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blocks = join(root, 'blocks');
  mkdirSync(blocks, { recursive: true });
  return { root, blocks };
}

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

test('bundled blocks use inline gutendocs in block.json with zero sidecars', () => {
  const registry = discoverBlocks();
  const slugs = readdirSync(BUNDLED_BLOCKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(slugs, ['callout', 'card', 'cards', 'code', 'since', 'steps', 'tab', 'tabs']);
  assert.equal(registry.blocks.size, 8);

  const directiveBlocks = ['callout', 'card', 'cards', 'since', 'steps', 'tab', 'tabs'];
  for (const slug of slugs) {
    const dir = join(BUNDLED_BLOCKS_DIR, slug);
    assert.equal(existsSync(join(dir, 'gutendocs.json')), false, `src/blocks/${slug}/gutendocs.json must be removed`);
    const raw = JSON.parse(readFileSync(join(dir, 'block.json'), 'utf8'));
    if (directiveBlocks.includes(slug)) {
      assert.equal(typeof raw.gutendocs?.directive, 'string', `src/blocks/${slug}/block.json must declare inline gutendocs.directive`);
      assert.equal(Object.hasOwn(raw.gutendocs, 'version'), false, `src/blocks/${slug}/block.json must not declare gutendocs.version`);
      assert.equal(Object.hasOwn(raw.gutendocs, 'render'), false, `src/blocks/${slug}/block.json must not declare gutendocs.render`);
    }
  }

  for (const directive of ['note', 'tip', 'warning', 'danger', 'tabs', 'tab', 'steps', 'cards', 'card', 'since']) {
    assert.ok(registry.directives.has(directive), `missing bundled directive "${directive}"`);
  }
  for (const slug of CORE_LAYOUT_DIRECTIVES) {
    assert.equal(registry.directives.get(slug)?.name, `core/${slug}`, `missing core directive "${slug}"`);
  }
  for (const slug of directiveBlocks) {
    const plugin = registry.blocks.get(`gutendocs/${slug}`);
    assert.ok(plugin?.mapping, `expected inline mapping for gutendocs/${slug}`);
    assert.equal(Object.hasOwn(plugin.metadata, 'gutendocs'), false, `staged metadata for gutendocs/${slug} must strip gutendocs`);
    assert.equal(Object.hasOwn(plugin.metadata, '$schema'), false, `staged metadata for gutendocs/${slug} must strip $schema`);
  }
  assert.equal(registry.blocks.get('gutendocs/code')?.mapping ?? null, null);
});

test('local dynamic block never executes in Node, parses directives/aliases, round-trips edits, and validates attributes', (t) => {
  const { blocks } = createTempBlocks(t);
  const folder = addRawBlock(
    blocks,
    'hint',
    {
      apiVersion: 3,
      name: 'demo/hint',
      title: 'Hint',
      category: 'text',
      attributes: {
        level: { type: 'integer' },
        kind: { type: 'string', enum: ['short', 'long'] },
      },
      gutendocs: {
        directive: 'hint',
        aliases: ['clue'],
      },
    },
    {
      'render.php': '<?php echo "<aside>" . $content . "</aside>";\n',
      'editor.js': 'throw new Error("editor.js must never execute in Node");\n',
      'style.css': '.wp-block-demo-hint { padding: 8px; }\n',
      'view.js': 'throw new Error("view.js must never execute in Node");\n',
    },
  );

  const registry = discoverBlocks({ blocks });
  const plugin = registry.blocks.get('demo/hint');
  assert.ok(plugin);
  assert.equal(plugin.builtin, false);
  assert.equal(plugin.files.style, join(folder, 'style.css'));
  assert.equal(plugin.files.render, join(folder, 'render.php'));
  assert.equal(Object.hasOwn(plugin.metadata, 'gutendocs'), false);

  const source = '---\ntitle: Demo\n---\n::::clue {"level":2}\n:::tip\n**Look** here\n:::\n::::\n';
  const doc = parseDocument(Buffer.from(source), { path: 'docs/pages/demo.md', ...registry });
  assert.match(doc.postContent, /<!-- wp:demo\/hint \{"level":2\} -->\n<!-- wp:gutendocs\/callout/);
  assert.doesNotMatch(doc.postContent, /wp-block-demo-hint|<aside\b/);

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

test('static blocks without gutendocs, minimal WP block.json, and absent project blocks directory are supported', (t) => {
  const { blocks } = createTempBlocks(t);
  addRawBlock(
    blocks,
    'badge',
    {
      name: 'demo/badge',
      title: 'Badge',
      attributes: { label: { type: 'string', default: 'New' } },
    },
    { 'editor.js': DEFAULT_EDITOR_JS('demo/badge') },
  );

  const registry = discoverBlocks({ blocks });
  assert.ok(registry.blocks.has('demo/badge'));
  assert.equal(registry.directives.has('badge'), false);

  const bundledKeys = [...discoverBlocks().blocks.keys()];
  assert.deepEqual(
    [...discoverBlocks({ blocks: join(blocks, 'does-not-exist') }).blocks.keys()],
    bundledKeys,
  );
});

test('auto-discovers editor.js, style.css, view.js, and render.php, supports [] opt-outs, overrides, and standard WP resource fields', (t) => {
  const { blocks } = createTempBlocks(t);

  // 1. Full auto-discovery including render.php
  const autoDir = addRawBlock(
    blocks,
    'auto',
    {
      apiVersion: 3,
      name: 'demo/auto',
      title: 'Auto',
      category: 'design',
      gutendocs: { directive: 'auto' },
    },
    {
      'render.php': '<?php echo "<div>Auto</div>";\n',
      'editor.js': DEFAULT_EDITOR_JS('demo/auto'),
      'style.css': '.wp-block-demo-auto {}\n',
      'view.js': '// view\n',
    },
  );

  // 2. render.php-only dynamic block with no editor.js and explicit [] opt-outs for style/viewScript/editorScript
  const optOutDir = addRawBlock(
    blocks,
    'optout',
    {
      apiVersion: 3,
      name: 'demo/optout',
      title: 'Opt Out',
      category: 'design',
      editorScript: [],
      style: [],
      viewScript: [],
      gutendocs: { directive: 'optout' },
    },
    {
      'render.php': '<?php echo "<div>Opt Out</div>";\n',
      'editor.js': '// disabled\n',
      'style.css': '/* disabled */\n',
      'view.js': '// disabled\n',
    },
  );

  // 3. Explicit arrays, partial overrides, standard WP resource fields, and .asset.php
  const wpResDir = addRawBlock(
    blocks,
    'wpres',
    {
      apiVersion: 3,
      name: 'demo/wpres',
      title: 'WP Resources',
      category: 'design',
      render: 'file:./php/render.php',
      editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
      script: 'file:./js/shared.js',
      editorStyle: 'file:./css/editor.css',
      style: ['file:./css/base.css', 'file:./css/theme.css'],
      viewStyle: 'file:./css/view.css',
      viewScriptModule: 'file:./js/module.js',
      variations: [{ name: 'alt', title: 'Alt' }],
    },
    {
      'php/render.php': '<?php echo "<div>WP Res</div>";\n',
      'js/helpers.js': '// helpers\n',
      'js/edit.js': DEFAULT_EDITOR_JS('demo/wpres'),
      'js/edit.asset.php': "<?php return array('dependencies' => array('wp-blocks'), 'version' => '1');\n",
      'js/shared.js': '// shared\n',
      'js/module.js': 'export const ok = true;\n',
      'css/editor.css': '.ed {}\n',
      'css/base.css': '.base {}\n',
      'css/theme.css': '.theme {}\n',
      'css/view.css': '.view {}\n',
      'view.js': '// auto-discovered view\n',
    },
  );

  const registry = discoverBlocks({ blocks });

  const auto = registry.blocks.get('demo/auto');
  assert.equal(auto.metadata.render, 'file:./render.php');
  assert.equal(auto.metadata.editorScript, 'file:./editor.js');
  assert.equal(auto.metadata.style, 'file:./style.css');
  assert.equal(auto.metadata.viewScript, 'file:./view.js');
  assert.equal(auto.files.render, join(autoDir, 'render.php'));
  assert.equal(auto.files.editorScript, join(autoDir, 'editor.js'));
  assert.equal(auto.files.style, join(autoDir, 'style.css'));
  assert.equal(auto.files.viewScript, join(autoDir, 'view.js'));

  const optout = registry.blocks.get('demo/optout');
  assert.equal(optout.metadata.render, 'file:./render.php');
  assert.equal(optout.files.render, join(optOutDir, 'render.php'));
  assert.deepEqual(optout.metadata.editorScript, []);
  assert.deepEqual(optout.metadata.style, []);
  assert.deepEqual(optout.metadata.viewScript, []);
  assert.equal(optout.files.editorScript, undefined);
  assert.equal(optout.files.style, undefined);
  assert.equal(optout.files.viewScript, undefined);

  const wpres = registry.blocks.get('demo/wpres');
  assert.equal(wpres.metadata.render, 'file:./php/render.php');
  assert.deepEqual(wpres.metadata.editorScript, ['file:./js/helpers.js', 'file:./js/edit.js']);
  assert.equal(wpres.metadata.script, 'file:./js/shared.js');
  assert.equal(wpres.metadata.editorStyle, 'file:./css/editor.css');
  assert.deepEqual(wpres.metadata.style, ['file:./css/base.css', 'file:./css/theme.css']);
  assert.equal(wpres.metadata.viewStyle, 'file:./css/view.css');
  assert.equal(wpres.metadata.viewScriptModule, 'file:./js/module.js');
  assert.equal(wpres.metadata.viewScript, 'file:./view.js');
  assert.deepEqual(wpres.metadata.variations, [{ name: 'alt', title: 'Alt' }]);
  assert.equal(wpres.files.render, join(wpResDir, 'php', 'render.php'));
  assert.equal(wpres.files.viewScript, join(wpResDir, 'view.js'));
});

test('rejects stray block-local gutendocs.json, misplaced root mapping keys, unknown gutendocs keys, and invalid mappings', (t) => {
  const base = {
    apiVersion: 3,
    name: 'demo/check',
    title: 'Check',
    category: 'text',
    attributes: {
      title: { type: 'string' },
      tone: { type: 'string', enum: ['ok'] },
    },
  };
  const baseFiles = { 'editor.js': DEFAULT_EDITOR_JS('demo/check') };

  // Stray block-local gutendocs.json (alone and alongside inline gutendocs)
  for (const [label, manifest, sidecar] of [
    ['stray sidecar alone', base, JSON.stringify({ directive: 'check' })],
    ['stray sidecar with inline gutendocs', { ...base, gutendocs: { directive: 'check' } }, JSON.stringify({ directive: 'check' })],
    ['malformed stray sidecar', base, '{ invalid json'],
  ]) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'stray', manifest, { ...baseFiles, 'gutendocs.json': sidecar });
    assert.throws(() => discoverBlocks({ blocks }), /gutendocs\.json/i, label);
  }

  // Misplaced root mapping keys
  for (const [key, value] of [
    ['directive', 'check'],
    ['aliases', ['alt']],
    ['aliasAttribute', 'tone'],
    ['required', ['title']],
  ]) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'misplaced', { ...base, [key]: value }, baseFiles);
    assert.throws(
      () => discoverBlocks({ blocks }),
      (err) => err.message.includes(key) && /gutendocs/i.test(err.message),
      `misplaced root key "${key}"`,
    );
  }

  // Invalid gutendocs shapes, removed keys (version/render), nulls, and subfield errors
  const badGutendocs = [
    ['null gutendocs', null, /gutendocs/],
    ['array gutendocs', [], /gutendocs/],
    ['removed version key', { version: 1, directive: 'ok' }, /version/],
    ['removed render key', { directive: 'ok', render: { tag: 'aside' } }, /render/],
    ['unknown key', { directive: 'ok', bogus: true }, /bogus/],
    ['explicit null directive', { directive: null }, /directive/],
    ['explicit null aliases', { directive: 'ok', aliases: null }, /aliases/],
    ['explicit null aliasAttribute', { directive: 'ok', aliasAttribute: null }, /aliasAttribute/],
    ['explicit null required', { directive: 'ok', required: null }, /required/],
    ['missing directive', { aliases: ['alt'] }, /directive/],
    ['invalid directive slug', { directive: 'Bad Slug' }, /directive/],
    ['invalid alias slug', { directive: 'ok', aliases: ['UPPER'] }, /aliases/],
    ['undeclared aliasAttribute', { directive: 'ok', aliasAttribute: 'missing' }, /aliasAttribute/],
    ['incompatible aliasAttribute', { directive: 'ok', aliases: ['other'], aliasAttribute: 'tone' }, /aliasAttribute/],
    ['undeclared required attr', { directive: 'ok', required: ['nope'] }, /required/],
  ];

  for (const [label, gutendocs, pattern] of badGutendocs) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'bad-map', { ...base, gutendocs }, baseFiles);
    assert.throws(() => discoverBlocks({ blocks }), pattern, label);
  }

  // Source attribute on directive-mapped block is rejected
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(
      blocks,
      'sourced',
      {
        ...base,
        attributes: { body: { type: 'string', source: 'html' } },
        gutendocs: { directive: 'sourced' },
      },
      baseFiles,
    );
    assert.throws(() => discoverBlocks({ blocks }), /source/i);
  }

  // Duplicate directive/alias collisions across local blocks and built-in directives
  for (const [label, setup] of [
    [
      'local vs local directive',
      (blocks) => {
        addRawBlock(blocks, 'alpha', { ...base, name: 'demo/alpha', gutendocs: { directive: 'shared' } }, baseFiles);
        addRawBlock(blocks, 'beta', { ...base, name: 'demo/beta', gutendocs: { directive: 'shared' } }, baseFiles);
      },
    ],
    [
      'local alias vs local directive',
      (blocks) => {
        addRawBlock(blocks, 'alpha', { ...base, name: 'demo/alpha', gutendocs: { directive: 'shared' } }, baseFiles);
        addRawBlock(blocks, 'beta', { ...base, name: 'demo/beta', gutendocs: { directive: 'other', aliases: ['shared'] } }, baseFiles);
      },
    ],
    [
      'local vs bundled directive',
      (blocks) => {
        addRawBlock(blocks, 'clash', { ...base, name: 'demo/clash', gutendocs: { directive: 'note' } }, baseFiles);
      },
    ],
    ...CORE_LAYOUT_DIRECTIVES.flatMap((slug) => [
      [`local directive vs reserved "${slug}"`, (blocks) => addRawBlock(blocks, `d-${slug}`, { ...base, name: `demo/d-${slug}`, gutendocs: { directive: slug } }, baseFiles)],
      [`local alias vs reserved "${slug}"`, (blocks) => addRawBlock(blocks, `a-${slug}`, { ...base, name: `demo/a-${slug}`, gutendocs: { directive: `x-${slug}`, aliases: [slug] } }, baseFiles)],
    ]),
  ]) {
    const { blocks } = createTempBlocks(t);
    setup(blocks);
    assert.throws(() => discoverBlocks({ blocks }), /already registered|duplicate/i, label);
  }
});

test('rejects invalid block names, path escapes, missing declared assets, and symlinks', (t) => {
  const base = { apiVersion: 3, name: 'demo/safe', title: 'Safe', category: 'text' };
  const baseFiles = { 'editor.js': DEFAULT_EDITOR_JS('demo/safe'), 'style.css': '.s{}\n', 'render.php': '<?php echo "";\n' };

  const invalidCases = [
    ['uppercase block name', { ...base, name: 'Demo/Safe' }, baseFiles, /name/i],
    ['reserved core namespace', { ...base, name: 'core/custom' }, baseFiles, /reserved|core\//i],
    ['reserved core-embed namespace', { ...base, name: 'core-embed/custom' }, baseFiles, /reserved|core-embed\//i],
    ['duplicate bundled block name', { ...base, name: 'gutendocs/cards' }, baseFiles, /duplicate/i],
    ['render empty array opt-out disallowed', { ...base, render: [] }, baseFiles, /render/i],
    ['missing declared render file', { ...base, render: 'file:./missing.php' }, baseFiles, /missing/i],
    ['missing declared style array item', { ...base, style: ['file:./style.css', 'file:./missing.css'] }, baseFiles, /missing/i],
    ['render traversal file:./../escape.php', { ...base, render: 'file:./../escape.php' }, baseFiles, /\.\.|escape|traversal/i],
    ['style traversal file:../escape.css', { ...base, style: 'file:../escape.css' }, baseFiles, /\.\.|escape|traversal/i],
    ['editorScript traversal in-block', { ...base, editorScript: 'file:./js/../editor.js' }, { ...baseFiles, 'js/x.js': '' }, /\.\.|traversal/i],
    ['noncanonical dot segment', { ...base, style: 'file:././style.css' }, baseFiles, /noncanonical|\./i],
    ['backslash path separator', { ...base, editorScript: 'file:./js\\editor.js' }, baseFiles, /backslash|slash/i],
    ['viewStyle escape', { ...base, viewStyle: 'file:./../view.css' }, baseFiles, /\.\.|escape|traversal/i],
    ['viewScriptModule escape', { ...base, viewScriptModule: 'file:./../mod.js' }, baseFiles, /\.\.|escape|traversal/i],
  ];

  for (const [label, manifest, files, pattern] of invalidCases) {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'case', manifest, files);
    assert.throws(() => discoverBlocks({ blocks }), pattern, label);
  }

  // Invalid block folder slug fails discovery
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'Bad_Slug', base, baseFiles);
    assert.throws(() => discoverBlocks({ blocks }), /slug|Bad_Slug/i, 'invalid folder slug');
  }

  // Duplicate local block name across two folders fails discovery
  {
    const { blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'one', base, baseFiles);
    addRawBlock(blocks, 'two', base, baseFiles);
    assert.throws(() => discoverBlocks({ blocks }), /duplicate/i, 'duplicate local block name');
  }

  // Directory occupying a conventional asset name fails discovery
  for (const dirName of ['editor.js', 'style.css', 'view.js', 'render.php']) {
    const { blocks } = createTempBlocks(t);
    const other = Object.fromEntries(Object.entries(baseFiles).filter(([k]) => k !== dirName));
    const dir = addRawBlock(blocks, 'dir-asset', base, other);
    mkdirSync(join(dir, dirName));
    assert.throws(() => discoverBlocks({ blocks }), /regular file|directory/i, `directory at ${dirName}`);
  }

  // Symlink matrix: blocks root, block dir, subdir, block.json, render.php, dangling link
  {
    const { blocks } = createTempBlocks(t);
    const dir = addRawBlock(blocks, 'dangling', base, baseFiles);
    symlinkSync('/nonexistent/target.js', join(dir, 'extra.js'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic link/i, 'dangling symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    addRawBlock(blocks, 'real', base, baseFiles);
    const linkedRoot = join(root, 'linked-blocks');
    symlinkSync(blocks, linkedRoot);
    assert.throws(() => discoverBlocks({ blocks: linkedRoot }), /symbolic link/i, 'blocks root symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const realBlock = join(root, 'real-block');
    mkdirSync(realBlock, { recursive: true });
    writeFileSync(join(realBlock, 'block.json'), JSON.stringify(base));
    writeFileSync(join(realBlock, 'editor.js'), baseFiles['editor.js']);
    symlinkSync(realBlock, join(blocks, 'linked'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic link/i, 'block dir symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const outsidePhp = join(root, 'outside.php');
    writeFileSync(outsidePhp, '<?php echo "bad";\n');
    const dir = addRawBlock(blocks, 'sym-render', base, { 'editor.js': baseFiles['editor.js'] });
    symlinkSync(outsidePhp, join(dir, 'render.php'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic link/i, 'render.php symlink');
  }
  {
    const { root, blocks } = createTempBlocks(t);
    const outsideManifest = join(root, 'outside-block.json');
    writeFileSync(outsideManifest, JSON.stringify(base));
    const dir = join(blocks, 'manifest-link');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'editor.js'), baseFiles['editor.js']);
    symlinkSync(outsideManifest, join(dir, 'block.json'));
    assert.throws(() => discoverBlocks({ blocks }), /symbolic link/i, 'block.json symlink');
  }
});

test('buildDirectives works standalone, rejects non-finite numbers, missing directive, and removed version/render keys', () => {
  const blocks = new Map([
    [
      'my-docs/metric',
      {
        name: 'my-docs/metric',
        metadata: {
          attributes: {
            score: { type: 'number' },
            count: { type: 'integer' },
            tone: { type: 'string', enum: ['metric', 'kpi'] },
          },
        },
        mapping: { directive: 'metric', aliases: ['kpi'], aliasAttribute: 'tone' },
      },
    ],
  ]);
  const directives = buildDirectives(blocks);
  for (const slug of CORE_LAYOUT_DIRECTIVES) {
    assert.equal(directives.get(slug)?.name, `core/${slug}`, `buildDirectives must pre-seed "${slug}"`);
  }
  const entry = directives.get('metric');
  assert.equal(entry.name, 'my-docs/metric');
  assert.deepEqual(entry.defaults, { tone: 'metric' });
  assert.deepEqual(directives.get('kpi').defaults, { tone: 'kpi' });
  assert.equal(entry.validate({ score: 1.5, count: 2 }), true);
  assert.equal(entry.validate({ score: Number.NaN }), false);
  assert.equal(entry.validate({ score: Number.POSITIVE_INFINITY }), false);
  assert.equal(entry.validate({ count: Number.NaN }), false);

  for (const [label, mapping, pattern] of [
    ['missing directive', {}, /directive/i],
    ['removed version key', { version: 1, directive: 'a' }, /version/i],
    ['removed render key', { directive: 'a', render: {} }, /render/i],
  ]) {
    assert.throws(
      () => buildDirectives(new Map([['demo/bad', { name: 'demo/bad', metadata: { attributes: {} }, mapping }]])),
      pattern,
      label,
    );
  }
});
