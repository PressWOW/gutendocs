import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverBlocks, stageLightweightBlocks } from '../../src/blocks/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLED_BLOCKS_DIR = path.join(REPO_ROOT, 'src', 'blocks');

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function toStageEntries(blocksMap) {
  const usedSlugs = new Set();
  const out = [];
  for (const plugin of blocksMap.values()) {
    const baseSlug = path.basename(plugin.directory);
    const slug = usedSlugs.has(baseSlug) ? plugin.name.replace('/', '--') : baseSlug;
    usedSlugs.add(slug);
    out.push({
      slug,
      name: plugin.name,
      dirPath: plugin.directory,
      metadata: plugin.metadata,
    });
  }
  return out;
}

function writeBlock(root, slug, manifest, files = {}) {
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  const raw = typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2);
  writeFileSync(path.join(dir, 'block.json'), raw);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

test('stageLightweightBlocks strips gutendocs and $schema, preserves WP resource fields, materializes auto-discovered assets including render.php/.asset.php, and leaves source bytes unchanged', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-stage-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const srcRoot = path.join(root, 'blocks');
  const stageRoot = path.join(root, 'staged');

  const fullDir = writeBlock(
    srcRoot,
    'full',
    {
      $schema: 'https://schemas.wp.org/trunk/block.json',
      apiVersion: 3,
      name: 'demo/full',
      title: 'Full',
      category: 'design',
      version: '2.1.0',
      icon: 'star-filled',
      description: 'Full block metadata.',
      keywords: ['full', 'demo'],
      textdomain: 'demo',
      parent: ['core/group'],
      ancestor: ['core/post-content'],
      allowedBlocks: ['core/paragraph'],
      providesContext: { 'demo/id': 'blockId' },
      usesContext: ['postId'],
      supports: { html: false, interactivity: { interactive: true, clientNavigation: true } },
      selectors: { root: '.wp-block-demo-full' },
      styles: [{ name: 'plain', label: 'Plain', isDefault: true }],
      example: { attributes: { blockId: 'ex' } },
      blockHooks: { 'core/post-content': 'after' },
      variations: [{ name: 'alt', title: 'Alt' }],
      attributes: { blockId: { type: 'string', default: '' } },
      editorStyle: 'file:./editor.css',
      viewStyle: 'file:./view.css',
      script: 'file:./shared.js',
      gutendocs: { directive: 'full' },
    },
    {
      'render.php': '<?php echo "<aside>Full</aside>";\n',
      'editor.js': '// editor\n',
      'editor.asset.php': "<?php return array('dependencies' => array('wp-blocks'), 'version' => '1');\n",
      'editor.css': '.editor-full { outline: 1px dashed; }\n',
      'style.css': '@import "./css/sub.css";\n.demo-full { padding: 4px; }\n',
      'css/sub.css': '.demo-full-sub { color: inherit; }\n',
      'view.css': '.view-full { color: inherit; }\n',
      'shared.js': '// shared\n',
      'view.js': '// view\n',
    },
  );

  const overrideDir = writeBlock(
    srcRoot,
    'override',
    {
      apiVersion: 3,
      name: 'demo/override',
      title: 'Override',
      category: 'design',
      editorScript: [],
      style: [],
      viewScript: [],
      render: 'file:./php/render-custom.php',
      gutendocs: { directive: 'override' },
    },
    {
      'editor.js': '// opted out\n',
      'style.css': '/* opted out */\n',
      'view.js': '// opted out\n',
      'php/render-custom.php': '<?php echo "<div>Override</div>";\n',
    },
  );

  const fullManifestHash = sha256File(path.join(fullDir, 'block.json'));
  const overrideManifestHash = sha256File(path.join(overrideDir, 'block.json'));

  const registry = discoverBlocks({ blocks: srcRoot });
  const localOnly = new Map(
    [...registry.blocks.entries()].filter(([, plugin]) => !plugin.builtin),
  );
  const staged = stageLightweightBlocks(toStageEntries(localOnly), stageRoot);
  assert.equal(staged.length, 2);

  // Source block.json files stay byte-identical.
  assert.equal(sha256File(path.join(fullDir, 'block.json')), fullManifestHash);
  assert.equal(sha256File(path.join(overrideDir, 'block.json')), overrideManifestHash);

  const stagedFull = JSON.parse(readFileSync(path.join(stageRoot, 'full', 'block.json'), 'utf8'));
  assert.equal(Object.hasOwn(stagedFull, 'gutendocs'), false);
  assert.equal(Object.hasOwn(stagedFull, '$schema'), false);
  assert.equal(stagedFull.version, '2.1.0');
  assert.equal(stagedFull.icon, 'star-filled');
  assert.equal(stagedFull.description, 'Full block metadata.');
  assert.deepEqual(stagedFull.keywords, ['full', 'demo']);
  assert.equal(stagedFull.textdomain, 'demo');
  assert.deepEqual(stagedFull.parent, ['core/group']);
  assert.deepEqual(stagedFull.ancestor, ['core/post-content']);
  assert.deepEqual(stagedFull.allowedBlocks, ['core/paragraph']);
  assert.deepEqual(stagedFull.providesContext, { 'demo/id': 'blockId' });
  assert.deepEqual(stagedFull.usesContext, ['postId']);
  assert.deepEqual(stagedFull.supports, { html: false, interactivity: { interactive: true, clientNavigation: true } });
  assert.deepEqual(stagedFull.selectors, { root: '.wp-block-demo-full' });
  assert.deepEqual(stagedFull.styles, [{ name: 'plain', label: 'Plain', isDefault: true }]);
  assert.deepEqual(stagedFull.example, { attributes: { blockId: 'ex' } });
  assert.deepEqual(stagedFull.blockHooks, { 'core/post-content': 'after' });
  assert.deepEqual(stagedFull.variations, [{ name: 'alt', title: 'Alt' }]);
  assert.equal(stagedFull.render, 'file:./render.php');
  assert.equal(stagedFull.editorScript, 'file:./editor.js');
  assert.equal(stagedFull.style, 'file:./style.css');
  assert.equal(stagedFull.viewScript, 'file:./view.js');
  assert.equal(stagedFull.editorStyle, 'file:./editor.css');
  assert.equal(stagedFull.viewStyle, 'file:./view.css');
  assert.equal(stagedFull.script, 'file:./shared.js');
  assert.equal(existsSync(path.join(stageRoot, 'full', 'render.php')), true);
  assert.equal(existsSync(path.join(stageRoot, 'full', 'editor.asset.php')), true);
  assert.equal(existsSync(path.join(stageRoot, 'full', 'css', 'sub.css')), true);

  const stagedOverride = JSON.parse(readFileSync(path.join(stageRoot, 'override', 'block.json'), 'utf8'));
  assert.equal(Object.hasOwn(stagedOverride, 'gutendocs'), false);
  assert.deepEqual(stagedOverride.editorScript, []);
  assert.deepEqual(stagedOverride.style, []);
  assert.deepEqual(stagedOverride.viewScript, []);
  assert.equal(stagedOverride.render, 'file:./php/render-custom.php');
  assert.equal(existsSync(path.join(stageRoot, 'override', 'php', 'render-custom.php')), true);
});

test('stageLightweightBlocks stages bundled blocks with stripped gutendocs and $schema', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-stage-bundled-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stageRoot = path.join(root, 'staged');

  const registry = discoverBlocks();
  stageLightweightBlocks(toStageEntries(registry.blocks), stageRoot);

  const bundledDirs = readdirSync(BUNDLED_BLOCKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(bundledDirs.length > 0, 'expected bundled blocks under src/blocks/');

  for (const slug of bundledDirs) {
    const srcJson = JSON.parse(readFileSync(path.join(BUNDLED_BLOCKS_DIR, slug, 'block.json'), 'utf8'));
    delete srcJson.$schema;
    delete srcJson.gutendocs;
    const stagedJson = JSON.parse(readFileSync(path.join(stageRoot, slug, 'block.json'), 'utf8'));
    assert.deepEqual(stagedJson, srcJson, `bundled block ${slug} staged metadata drifted`);
    assert.equal(Object.hasOwn(stagedJson, 'gutendocs'), false);
    assert.equal(Object.hasOwn(stagedJson, '$schema'), false);
  }
});

test('stageLightweightBlocks refuses symlinks and detects staged-slug collisions', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-stage-safety-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stageRoot = path.join(root, 'staged');

  const dirA = writeBlock(
    path.join(root, 'a'),
    'box',
    { apiVersion: 3, name: 'a/b', title: 'A', category: 'text', editorScript: 'file:./editor.js' },
    { 'editor.js': '// a\n' },
  );
  const dirB = writeBlock(
    path.join(root, 'b'),
    'box',
    { apiVersion: 3, name: 'a--b/c', title: 'B', category: 'text', editorScript: 'file:./editor.js' },
    { 'editor.js': '// b\n' },
  );

  // Explicit collision on destination slug.
  assert.throws(
    () =>
      stageLightweightBlocks(
        [
          { slug: 'a--b', name: 'a/b', dirPath: dirA, metadata: JSON.parse(readFileSync(path.join(dirA, 'block.json'), 'utf8')) },
          { slug: 'a--b', name: 'a--b/c', dirPath: dirB, metadata: JSON.parse(readFileSync(path.join(dirB, 'block.json'), 'utf8')) },
        ],
        stageRoot,
      ),
    /collision/i,
  );

  // Symlink inside block dir must be rejected and never dereferenced.
  const symDir = writeBlock(
    path.join(root, 'sym'),
    'linked',
    { apiVersion: 3, name: 'demo/sym', title: 'Sym', category: 'text', editorScript: 'file:./editor.js' },
    { 'editor.js': '// ok\n' },
  );
  const outsideFile = path.join(root, 'outside.js');
  writeFileSync(outsideFile, '// outside\n');
  symlinkSync(outsideFile, path.join(symDir, 'extra.js'));
  assert.throws(
    () =>
      stageLightweightBlocks(
        [{ slug: 'linked', name: 'demo/sym', dirPath: symDir, metadata: JSON.parse(readFileSync(path.join(symDir, 'block.json'), 'utf8')) }],
        stageRoot,
      ),
    /symbolic link/,
  );
  assert.equal(existsSync(path.join(stageRoot, 'linked')), false);
});
