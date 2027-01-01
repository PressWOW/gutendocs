import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDirectiveRegistry, parseDocument, serializeDocument } from '../../src/content/index.js';

const header = '---\ntitle: Test\n---\n';
const path = 'docs/pages/test.md';
const parse = (body, options) => parseDocument(Buffer.from(header + body), { path, ...options });
function edit(doc, before, after, options) {
  assert.ok(doc.postContent.includes(before));
  return serializeDocument(doc, { postContent: doc.postContent.replace(before, () => after), ...options });
}

// Validated by wp.blocks.parse and wp.blocks.serialize in WordPress 7.2.
test('standard Markdown maps to editor save markup', () => {
  const doc = parse(
    '# Heading\n\n**bold** _hi_ [test](foo.md) `hi`  \nmore\n\n3. first\n   - nested\n4. second\n\n> quote\n\n~~~js\n<!-- wp:code -->\nfoo\n~~~\n\n| header | Foo |\n|:---|---|\n| cell |bar|\n\n![Hi](foo.png)\n\n---',
  );
  assert.equal(
    doc.postContent,
    `<!-- wp:heading {"level":1} -->
<h1 class="wp-block-heading">Heading</h1>
<!-- /wp:heading -->

<!-- wp:paragraph -->
<p><strong>bold</strong> <em>hi</em> <a href="foo.md">test</a> <code>hi</code><br>more</p>
<!-- /wp:paragraph -->

<!-- wp:list {"ordered":true,"start":3} -->
<ol start="3" class="wp-block-list"><!-- wp:list-item -->
<li>first<!-- wp:list -->
<ul class="wp-block-list"><!-- wp:list-item -->
<li>nested</li>
<!-- /wp:list-item --></ul>
<!-- /wp:list --></li>
<!-- /wp:list-item -->

<!-- wp:list-item -->
<li>second</li>
<!-- /wp:list-item --></ol>
<!-- /wp:list -->

<!-- wp:quote -->
<blockquote class="wp-block-quote"><!-- wp:paragraph -->
<p>quote</p>
<!-- /wp:paragraph --></blockquote>
<!-- /wp:quote -->

<!-- wp:code -->
<pre class="wp-block-code"><code>&lt;!-- wp:code --&gt;
foo</code></pre>
<!-- /wp:code -->

<!-- wp:table -->
<figure class="wp-block-table"><table class="has-fixed-layout"><thead><tr><th class="has-text-align-left" data-align="left">header</th><th>Foo</th></tr></thead><tbody><tr><td class="has-text-align-left" data-align="left">cell</td><td>bar</td></tr></tbody></table></figure>
<!-- /wp:table -->

<!-- wp:image -->
<figure class="wp-block-image"><img src="foo.png" alt="Hi"/></figure>
<!-- /wp:image -->

<!-- wp:separator -->
<hr class="wp-block-separator has-alpha-channel-opacity"/>
<!-- /wp:separator -->`,
  );
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  for (const word of ['first', 'nested', '<p>quote', 'cell', 'foo</code>', 'Heading']) {
    const from = word.split('</code>')[0].replace('<p>', '');
    assert.deepEqual(
      edit(doc, word, word.replace(from, 'Updated')),
      Buffer.from(
        doc.buffer
          .toString()
          .replace(from === 'foo' ? '\nfoo\n' : from, from === 'foo' ? '\nUpdated\n' : 'Updated'),
      ),
    );
  }
});

test('literal code and HTML do not become live delimiters', () => {
  for (const body of [
    'Example `<!-- wp:group -->`.',
    '```html\n<!-- /wp:group -->\n```',
    '~~~\n:::note\n<!-- wp:group -->\n~~~',
    '<pre><!-- wp:group --></pre>',
    '    <!-- wp:group -->',
  ]) {
    const doc = parse(body, { directives: { note: 'gd/note' } });
    assert.doesNotMatch(doc.postContent, /<!-- \/?wp:group/);
    assert.equal(doc.tree.children.length, 1);
    assert.equal(doc.tree.children[0].children.length, 0);
    assert.strictEqual(serializeDocument(doc), doc.buffer);
  }
});

test('deep mixed wrappers retain exact attributes, spaces, siblings and Markdown', () => {
  const body = `<!-- wp:group {"layout":{"type":"constrained"}} -->
<div class="wp-block-group">

## Intro

<!-- wp:columns -->
<div class="wp-block-columns"><!-- wp:column -->
<div class="wp-block-column">

<!-- wp:vendor/box {"n": 1} -->
<section data-key="x">

**Change** here.

<!-- wp:vendor/empty /-->

</section>
<!-- /wp:vendor/box -->

</div>
<!-- /wp:column --></div>
<!-- /wp:columns -->

</div>
<!-- /wp:group -->`;
  const doc = parse(body);
  assert.match(doc.postContent, /wp:paragraph -->\n<p><strong>Change/);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.deepEqual(edit(doc, 'Change', 'Edit'), Buffer.from(header + body.replace('Change', 'Edit')));
  assert.deepEqual(edit(doc, '"n":1', '"n":2'), Buffer.from(header + body.replace('"n": 1', '"n":2')));
});

test('registered directive aliases and nesting are reversible and unregistered text stays literal', () => {
  const directives = createDirectiveRegistry({
    note: { name: 'gd/callout', defaults: { tone: 'info' } },
    tabs: 'gd/tabs',
  });
  const body = '::::tabs\n:::note[Read\\] me]\nTest\n:::\n::::\n\n:::other\nUnknown\n:::';
  const doc = parse(body, { directives });
  assert.match(doc.postContent, /wp:gd\/callout {"tone":"info","title":"Read\] me"}/);
  assert.match(doc.postContent, /:::other/);
  assert.deepEqual(edit(doc, 'Test', 'Changed'), Buffer.from(header + body.replace('Test', 'Changed')));
  assert.deepEqual(edit(doc, 'Read] me', 'Hello'), Buffer.from(header + body.replace('Read\\] me', 'Hello')));
  const json = parse(':::note {"tone":"warn"}\nTest\n:::', { directives });
  assert.match(json.postContent, /"tone":"warn"/);
  assert.throws(
    () =>
      createDirectiveRegistry([
        ['a', 'v/a'],
        ['a', 'v/b'],
      ]),
    /duplicate/,
  );
});

test('preview owner, normalized target and reverse mapping for Markdown links and images', () => {
  const owner = 'docs/pages/guide/install.md';
  const buffer = readFileSync(new URL('../fixtures/nested-docs/' + owner, import.meta.url));
  const doc = parseDocument(buffer, {
    path: owner,
    resolveAssetUrl(url, file, target) {
      assert.equal(file, owner);
      return '/session/' + target;
    },
  });
  assert.match(doc.postContent, /href="\/session\/docs\/pages\/index.md"/);
  assert.match(doc.postContent, /src="\/session\/docs\/pages\/guide\/package.svg"/);
  for (const word of ['Home', 'Package', 'first']) {
    assert.deepEqual(edit(doc, word, 'Changed'), Buffer.from(buffer.toString().replace(word, 'Changed')));
  }
  assert.deepEqual(
    edit(doc, '/session/docs/pages/guide/package.svg', '/uploads/new.svg', {
      restoreAssetUrl: (url) => (url === '/uploads/new.svg' ? './new.svg' : undefined),
    }),
    Buffer.from(buffer.toString().replace('package.svg', './new.svg')),
  );
});

test('broken delimiters and directive syntax have file and line diagnostics', () => {
  for (const body of [
    '<!-- wp:group -->',
    '<!-- /wp:columns -->',
    '<!-- wp:group {oops} -->',
    '<!-- wp: -->',
    '<!-- wp:group',
    '<!-- wp:a --><!-- /wp:b -->',
    ':::note[oops',
    ':::note {oops}',
    ':::note',
  ]) {
    assert.throws(() => parse(body, { directives: { note: 'gd/note' } }), /docs\/pages\/test.md:4:/);
  }
  assert.throws(
    () => parse(':::note\n:::note\n:::\n:::', { directives: { note: 'gd/note' } }),
    /:5:.*colons/,
  );
  const doc = parse('Body');
  const buffer = Buffer.from(doc.buffer);
  assert.throws(
    () => serializeDocument(doc, { postContent: '<!-- wp:block {"ref":42} /-->' }),
    /test.md:1:.*synced pattern/i,
  );
  assert.throws(() => serializeDocument(doc, { postContent: 'unsaved' }), /Expected serialized/);
  assert.deepEqual(doc.buffer, buffer);
});

test('opaque nested plugin HTML stays literal without an identifiable Markdown slot', () => {
  const body = '<!-- wp:vendor/card -->\n<div>\n<span>**Plain**</span>\n</div>\n<!-- /wp:vendor/card -->';
  const doc = parse(body);
  assert.equal(doc.postContent, body);
  assert.deepEqual(
    edit(doc, 'Plain', 'Still plain'),
    Buffer.from(header + body.replace('Plain', 'Still plain')),
  );
});
