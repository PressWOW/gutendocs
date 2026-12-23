import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverBlocks, buildPostContent } from '../../src/blocks/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

function project(t, overrides = {}, mapping = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gd-blocks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blocks = join(root, 'custom');
  const folder = join(blocks, 'hint');
  mkdirSync(folder, { recursive: true });
  const write = (file, data) =>
    writeFileSync(join(folder, file), typeof data === 'string' ? data : JSON.stringify(data));
  write('block.json', {
    apiVersion: 3,
    name: 'demo/hint',
    title: 'Hint',
    category: 'text',
    attributes: { level: { type: 'integer' }, kind: { enum: ['short', 'long'] } },
    editorScript: 'file:./editor.js',
    style: 'file:./style.css',
    viewScript: 'file:./view.js',
    ...overrides,
  });
  write(
    'editor.js',
    `wp.blocks.registerBlockType('demo/hint', {
    edit: () => wp.element.createElement(wp.blockEditor.InnerBlocks),
    save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content)
  });`,
  );
  write('style.css', '');
  write('view.js', '');
  if (mapping) write('gutendocs.json', { version: 1, directive: 'hint', aliases: ['clue'], ...mapping });
  return { blocks, folder, write };
}

test('local plugin never executes in Node and handles nested edits, aliases and fallback', (t) => {
  const paths = project(t);
  const registry = discoverBlocks(paths);
  assert.equal(registry.blocks.get('demo/hint').files.style, join(paths.folder, 'style.css'));
  const source = '---\ntitle: Demo\n---\n::::clue {"level":2}\n:::tip\n**Look** here\n:::\n::::\n';
  const doc = parseDocument(Buffer.from(source), registry);
  assert.match(buildPostContent(doc), /wp:demo\/hint .*\n<!-- wp:gutendocs\/callout/);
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
  assert.equal(discoverBlocks({ blocks: join(paths.folder, 'absent') }).blocks.size, 8);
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
