import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';

const fixture = readFileSync(
  new URL('../fixtures/nested-docs/docs/pages/guide/install.md', import.meta.url),
  'utf8',
);
const registry = discoverBlocks();
const parse = (source) => parseDocument(Buffer.from(fixture + '\n' + source), registry);
const edit = (doc, before, after) => {
  assert.ok(doc.postContent.includes(before));
  return serializeDocument(doc, { postContent: doc.postContent.replace(before, after) }).toString();
};

const source = [
  '::::::note[Setup\\] guide]',
  ':::::tabs',
  '::::tab {"key":"sh","label":"Unix"}',
  ':::steps',
  '1. **Install** the package.',
  '2. Run `npm test`.',
  ':::',
  '::::',
  '::::tab {"label":"Windows"}',
  '```ts title="src/main.ts"',
  'if (a < b && c) alert("Hello");',
  '```',
  '::::',
  ':::::',
  '::::::',
  '',
  '::::cards',
  ':::card {"href":"../index.md","title":"Home"}',
  'Go *back*.',
  ':::',
  '::::',
  '',
  ':::since {"version":"v1.2+"}',
  ':::',
  '',
].join('\n');

test('nested fixture preserves untouched Markdown and edits in all six components', () => {
  const doc = parse(source);
  assert.equal(serializeDocument(doc), doc.buffer);
  assert.match(doc.postContent, /wp:gutendocs\/callout {"tone":"note","title":"Setup\] guide"}/);
  for (const [before, after] of [
    ['the package', 'the library'],
    ['Unix', 'Linux'],
    ['src/main.ts', 'index.ts'],
    ['Hello', 'World'],
    ['../index.md","title"', '../other.md","title"'],
    ['back', 'home'],
    ['v1.2+', 'Beta'],
    ['Setup', 'Start'],
  ]) {
    assert.equal(edit(doc, before, after), fixture + '\n' + source.replace(before, after));
  }
});

test('build import retains core blocks, semantic HTML, link destinations and accessible controls', () => {
  const doc = parse(source);
  const html = buildPostContent(doc);
  assert.match(html, /wp:group/);
  assert.match(html, /<ol class="wp-block-list">/);
  assert.match(html, /<a href="\.\.\/index.md">Home<\/a>/);
  assert.match(html, /<em>back<\/em>/);
  assert.match(html, /<span>v1\.2\+<\/span>/);
  assert.match(html, /<div class="wp-block-gutendocs-callout" role="note" data-tone="note"><strong>Setup\] guide<\/strong>/);
  assert.doesNotMatch(html, /<aside\b[^>]*wp-block-gutendocs-callout/);
  assert.match(html, /<span class="gd-code__title">src\/main\.ts<\/span>/);
  assert.match(html, /<div class="gd-code__actions" data-pagefind-ignore="">/);
  assert.match(html, /<button type="button" class="gd-code__copy" data-gd-copy aria-label="Copy code from src\/main\.ts" data-pagefind-ignore="">Copy<\/button>/);
  assert.match(html, /<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""><\/span>/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-controls="gd-panel-0-0".*data-gd-tab-key="sh"/);
  assert.match(html, /role="tabpanel" id="gd-panel-0-1".* hidden>/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<code [^>]*>if \(a &lt; b &amp;&amp; c\) alert\("Hello"\);<\/code>/);
  assert.doesNotMatch(doc.postContent, /role="tablist"/);
});

test('all callout aliases serialize compactly with escaped titles', () => {
  const doc = parse(':::note[A\\]B]\nbody\n:::\n');
  for (const tone of ['tip', 'warning', 'danger']) {
    assert.equal(
      edit(doc, '"note"', JSON.stringify(tone)),
      fixture + '\n:::' + tone + '[A\\]B]\nbody\n:::\n',
    );
  }
});

test('only a titled language fence opts into enhanced code and edited delimiters expand', () => {
  const plain = ['```js', 'a', '```', '', '~~~ title="test"', 'b', '~~~'].join('\n');
  const doc = parse(plain + '\n\n```js title="app.js"\noriginal\n```');
  assert.equal(doc.postContent.match(/<!-- wp:code /g).length, 2);
  assert.equal(doc.postContent.match(/<!-- wp:gutendocs\/code /g).length, 1);
  assert.ok(edit(doc, 'original', '```').endsWith(plain + '\n\n````js title="app.js"\n```\n````'));
  assert.match(
    edit(doc, '"language":"js"', '"extra":true,"language":"js"'),
    /wp:gutendocs\/code .*"extra":true/,
  );
});

test('inline badge markup survives edits and unsafe links cannot become scripts', () => {
  const doc = parse(
    '<!-- wp:paragraph -->\n<p>New <!-- wp:gutendocs/since {"version":"Beta"} /--></p>\n<!-- /wp:paragraph -->',
  );
  assert.match(edit(doc, 'Beta', 'Deprecated'), /wp:gutendocs\/since {"version":"Deprecated"} \/-->/);
  const html = buildPostContent(parse(':::card {"title":"<unsafe>","href":"java\\tscript:alert(1)"}\n:::'));
  assert.match(html, /<strong>&lt;unsafe&gt;<\/strong>/);
});

test('new editor blocks serialize as directives and titled code without a prior source span', () => {
  const doc = parse('');
  const postContent =
    doc.postContent +
    '\n\n<!-- wp:gutendocs/code {"language":"ts","title":"index.ts","content":"let n = 1;"} /-->\n\n<!-- wp:gutendocs/since {"version":"Deprecated"} /-->';
  const saved = serializeDocument(doc, { postContent }).toString();
  assert.match(saved, /```ts title="index.ts"\nlet n = 1;\n```/);
  assert.match(saved, /:::since {"version":"Deprecated"}/);
});

test('opaque Gutenberg wrappers survive build imports', () => {
  const doc = parse(
    '<!-- wp:gutendocs/since {"version":"Beta"} -->\n<div class="badge">Beta</div>\n<!-- /wp:gutendocs/since -->',
  );
  assert.equal(buildPostContent(doc), doc.postContent);
});

test('shared builtin-blocks fixture parses all 8 built-in blocks and preserves untouched Markdown byte-for-byte', () => {
  const builtinFixtureBuf = readFileSync(
    new URL('../fixtures/builtin-blocks/docs/pages/index.md', import.meta.url),
  );
  const doc = parseDocument(builtinFixtureBuf, registry);

  // Collect all block names across the parsed tree
  const found = new Set();
  function walk(nodes) {
    for (const node of nodes) {
      found.add(node.name);
      if (node.children?.length) walk(node.children);
    }
  }
  walk(doc.tree.children);

  for (const expectedBlock of [
    'gutendocs/callout',
    'gutendocs/tabs',
    'gutendocs/tab',
    'gutendocs/code',
    'gutendocs/steps',
    'gutendocs/cards',
    'gutendocs/card',
    'gutendocs/since',
    'core/table',
    'core/code',
  ]) {
    assert.ok(found.has(expectedBlock), `expected shared fixture to include ${expectedBlock}`);
  }

  // Exact byte-for-byte no-op round-trip
  assert.deepEqual(serializeDocument(doc), builtinFixtureBuf);

  // Targeted edit preserves untouched table and plain code fence byte-for-byte
  const edited = serializeDocument(doc, {
    postContent: doc.postContent.replace('Important note', 'Revised note'),
  }).toString('utf8');
  assert.match(edited, /:::note\[Revised note\]/);
  assert.ok(edited.includes('| Table | GFM | Kept byte-for-byte |'));
  assert.ok(edited.includes('```json\n{\n  "preserved": true\n}\n```'));

  // Build HTML output contains semantic wrappers for all built-in blocks
  const buildHtml = buildPostContent(doc);
  assert.match(buildHtml, /<div class="wp-block-gutendocs-callout" role="note"/);
  assert.doesNotMatch(buildHtml, /<aside\b[^>]*wp-block-gutendocs-callout/);
  assert.match(buildHtml, /wp-block-gutendocs-tabs/);
  assert.match(buildHtml, /wp-block-gutendocs-tab/);
  assert.match(buildHtml, /wp-block-gutendocs-code/);
  assert.match(buildHtml, /wp-block-gutendocs-steps/);
  assert.match(buildHtml, /wp-block-gutendocs-cards/);
  assert.match(buildHtml, /wp-block-gutendocs-card/);
  assert.match(buildHtml, /wp-block-gutendocs-since/);
});

test('callout editor.js renders div role="note" and preserves InnerBlocks.Content save()', () => {
  const editorPath = new URL('../../src/blocks/callout/editor.js', import.meta.url);
  let registered = null;
  const InnerBlocks = () => null;
  InnerBlocks.Content = Symbol('InnerBlocks.Content');
  runInNewContext(
    readFileSync(editorPath, 'utf8'),
    {
      wp: {
        element: {
          createElement: (type, props, ...children) => ({ type, props, children }),
          useEffect: () => {},
        },
        blockEditor: {
          InnerBlocks,
          useBlockProps: (extra = {}) => ({ ...extra }),
        },
        blocks: {
          registerBlockType: (name, config) => {
            registered = { name, config };
          },
        },
      },
    },
    { filename: editorPath.pathname },
  );
  assert.equal(registered?.name, 'gutendocs/callout');
  const tree = registered.config.edit({ attributes: { tone: 'warning', title: 'Watch out' }, setAttributes() {} });
  assert.equal(tree.type, 'div');
  assert.equal(tree.props.role, 'note');
  assert.equal(tree.props['data-tone'], 'warning');
  const saved = registered.config.save();
  assert.equal(saved.type, InnerBlocks.Content);
});
