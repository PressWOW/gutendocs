import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

const header = '---\ntitle: Test\n---\n';
const parse = (body, options) => parseDocument(Buffer.from(header + body), options);
const post = (body, options) => parse(body, options).postContent;
function expectBody(doc, postContent, expected, options) {
  const saved = serializeDocument(doc, { postContent, ...options });
  assert.deepEqual(saved.toString(), header + expected);
}

test('preview URL collisions retain each occurrence through text edits and moves', () => {
  const options = { resolveAssetUrl: () => '/preview/a.png' };
  const first = '![First](./a.png)',
    second = '![Second](a.png)';
  const body = [first, second, 'Old'].join('\n\n');
  const doc = parse(body, options);
  for (const word of ['Old', 'First', 'Second']) {
    expectBody(doc, doc.postContent.replace(word, 'New'), body.replace(word, 'New'));
  }
  const moved = [second, first, 'Old'].join('\n\n');
  expectBody(doc, post(moved, options), moved);
  assert.throws(
    () => serializeDocument(doc, { postContent: doc.postContent + '\n\n' + post('![New](/preview/a.png)') }),
    /Ambiguous preview/,
  );
  const links = '[One](./a.md) and [Two](a.md)';
  const linked = parse(links, options);
  expectBody(linked, linked.postContent.replace('Two', 'Three'), links.replace('Two', 'Three'));
});

test('unset order in block and flow YAML preserves comments without touching neighbors', () => {
  for (const [yaml, expected] of [
    ['title: T\norder: -3\nstatus: draft', 'title: T\nstatus: draft'],
    ['order: 5 # keep\ntitle: T', '# keep\ntitle: T'],
    ['title: T\norder: 5', 'title: T'],
    ['{title: T, order: 5}', '{title: T}'],
    ['{order: 5, title: T}', '{title: T}'],
    ['{title: T, order: 5, extra: 1}', '{title: T, extra: 1}'],
  ]) {
    const buffer = (value) => Buffer.from(('\uFEFF---\n' + value + '\n---\n\nText').replaceAll('\n', '\r\n'));
    const doc = parseDocument(buffer(yaml));
    const saved = serializeDocument(doc, { metadata: { order: undefined } });
    assert.deepEqual(saved, buffer(expected));
    const reparsed = parseDocument(saved);
    assert(!Object.hasOwn(reparsed.authored, 'order'));
    assert.equal(reparsed.metadata.order, 0);
  }
});

test('malformed literal openers and indented fence examples do not hide later blocks', () => {
  for (const example of ['<pre>', '<code>', '    ```js', '```bad`info', '    ~~~']) {
    const doc = parse(example + '\n\n<!-- wp:vendor/live /-->');
    assert.equal(doc.tree.children.at(-1).name, 'vendor/live', example);
    assert.throws(() => parse(example + '\n\n<!-- wp:group -->'), /:6: Unclosed core\/group/);
    assert.strictEqual(serializeDocument(doc), doc.buffer);
  }
});

test('escape parity and CommonMark list fences distinguish examples from live blocks', () => {
  for (const marker of ['- ', '1. ', '> ']) {
    const indent = marker === '> ' ? marker : ' '.repeat(marker.length);
    const doc = parse(marker + '```html\n' + indent + '<!-- wp:group -->\n' + indent + '```');
    assert.match(doc.postContent, /&lt;!-- wp:group --&gt;/);
    assert.strictEqual(serializeDocument(doc), doc.buffer);
  }
  const even = '\\'.repeat(2);
  assert.match(parse(even + '`<!-- wp:group -->`').postContent, /<code>&lt;!-- wp:group --&gt;<\/code>/);
  assert.equal(parse(even + '<!-- wp:vendor/live /-->').tree.children.at(-1).name, 'vendor/live');
  assert.doesNotMatch(parse('\\<!-- wp:group -->').postContent, /<!-- wp:group/);
});

test('leaf HTML, inline Markdown slots and indented Gutenberg children are distinct', () => {
  for (const [name, tag] of [
    ['verse', 'pre'],
    ['vendor/leaf', 'p'],
    ['paragraph', 'p'],
    ['vendor/leaf', 'figure'],
    ['vendor/leaf', 'span'],
    ['vendor/leaf', 'custom-element'],
  ]) {
    const body = `<!-- wp:${name} -->\n<${tag}>\n*Literal*\n</${tag}>\n<!-- /wp:${name} -->`;
    assert.equal(post(body), body);
  }
  const group = (content) => '<!-- wp:group -->\n<div>\n\n' + content + '\n\n</div>\n<!-- /wp:group -->';
  assert.match(post(group('<kbd>Enter</kbd> **now**')), /<p><kbd>Enter<\/kbd> <strong>now<\/strong><\/p>/);
  const body = group('    <!-- wp:paragraph -->\n    <p>Text</p>\n    <!-- /wp:paragraph -->');
  const doc = parse(body);
  assert.equal(doc.tree.children[0].children[0].name, 'core/paragraph');
  expectBody(doc, doc.postContent.replace('Text', 'New'), body.replace('Text', 'New'));
});

test('nested byte spans cover the exact wrapper, Markdown leaf, and separators', () => {
  const source = '😄\n\n<!-- wp:group -->\n<div>\n\n:::note\n**café**\n:::\n\n</div>\n<!-- /wp:group -->';
  const doc = parse(source.replaceAll('\n', '\r\n'), { directives: { note: 'gd/note' } });
  const group = doc.spans.body.children[1];
  const note = group.children[0],
    leaf = note.children[0];
  const slice = (span) => doc.buffer.subarray(span.start, span.end).toString();
  assert.equal(slice(leaf), '**café**');
  assert.equal(slice(note), ':::note\r\n**café**\r\n:::');
  assert.equal(slice(group.fragments[0]), '<!-- wp:group -->\r\n<div>\r\n\r\n');
  assert.equal(slice(group.fragments[1]), '\r\n\r\n</div>\r\n<!-- /wp:group -->');
  assert.deepEqual(
    serializeDocument(doc, { postContent: doc.postContent.replace('café', 'té') }),
    Buffer.from(doc.buffer.toString().replace('café', 'té')),
  );
});

test('ordered list numbering follows positions while each moved item keeps its source', () => {
  for (const [before, after] of [
    ['1. __Alpha__\n2. Beta', '1. Beta\n2. __Alpha__'],
    ['1. Alpha\n2. Beta', '- Alpha\n- Beta'],
    ['- Alpha\n- Beta', '1. Alpha\n2. Beta'],
    ['1) Alpha\n2) Beta', '7) Alpha\n8) Beta'],
    ['- a < b\n- c', '- a > b\n- c'],
    ['- a &lt; b\n- c', '- a &gt; b\n- c'],
    ['1.  One\n    + Sub\n2.  Two', '1.  Two\n2.  One\n    + Sub'],
  ])
    expectBody(parse(before), post(after), after);
});

test('aliases survive insertion and deletion, select matching defaults, and tolerate registry removal', () => {
  const directives = {
    note: { name: 'gd/callout', defaults: { tone: 'note' } },
    warning: { name: 'gd/callout', defaults: { tone: 'warning' } },
  };
  const one = ':::warning\nFirst\n:::',
    two = ':::warning\nFirst\n\nSecond\n:::';
  for (const [before, after] of [
    [one, two],
    [two, one],
    ['Other', one],
  ]) {
    expectBody(parse(before, { directives }), post(after, { directives }), after);
  }
  const doc = parse(one, { directives });
  expectBody(doc, doc.postContent.replace('warning', 'note'), one.replace('warning', 'note'));
  const changed = doc.postContent.replace('warning', 'other');
  expectBody(doc, changed, ':::note {"tone":"other"}\nFirst\n:::', { directives: { note: directives.note } });
  const literal = '::::warning\nFirst\n\n:::\n\nSecond\n::::';
  const outer = parse(literal, { directives });
  assert.match(outer.postContent, /<p>:::<\/p>/);
  expectBody(outer, outer.postContent.replace('First', 'New'), literal.replace('First', 'New'));
});

test('nested reference definitions resolve links and images and stay out of visible HTML', () => {
  const body = '> [id]: a.md\n> [img]: a.png\n>\n> [Go][id]\n\n![Alt][img]';
  const doc = parse(body);
  assert.match(doc.postContent, /href="a.md">Go/);
  assert.match(doc.postContent, /src="a.png" alt="Alt"/);
  assert.doesNotMatch(doc.postContent, /\[id\]:|\[img\]:/);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
});

test('image alt brackets are escaped in newly generated and edited Markdown', () => {
  const expected = '![Close \\] now](a.png)';
  for (const body of ['placeholder', '![Old](a.png)']) expectBody(parse(body), post(expected), expected);
});

test('same-type edits match only within anchors and preserve adjacent separators', () => {
  const doc = parse('__Lost__\n\n# Anchor\n\n\n**Right**\n\n\n\nEnd');
  const expected = '# Anchor\n\n\n**Changed**\n\n\n\nEnd';
  expectBody(doc, post(expected), expected);
  const inserted = 'New\n\n' + expected;
  expectBody(parse(expected), post(inserted), inserted);
});

test('mixed container slot edits never multiply blank lines', () => {
  const group = (body) =>
    '<!-- wp:group {"x": 1} -->\n<div class="wp-block-group">\n\n' + body + '\n\n</div>\n<!-- /wp:group -->';
  for (const [from, to] of [
    ['One', 'One\n\nTwo'],
    ['One\n\nTwo', 'Two'],
    ['One\n\nThree', 'One\n\nTwo\n\nThree'],
  ]) {
    expectBody(parse(group(from)), post(group(to)), group(to));
  }
});

test('inserting at text boundaries preserves Markdown delimiters and separators', () => {
  for (const source of ['__x__', '## __x__', '1)  __x__', '> __x__', '***x***']) {
    const body = 'Start\r\n\r\n\r\n' + source + '\r\n\r\n\r\n\r\nEnd';
    const doc = parse(body);
    for (const text of ['yx', 'xy', 'xx']) {
      expectBody(doc, doc.postContent.replace('>x<', '>' + text + '<'), body.replace('x', text));
    }
  }
});

test('adjacent edits and removals do not steal the Markdown after an anchor', () => {
  const doc = parse('__Lost__\n\n# Anchor\n\n\n**Right**\n\n\n\nEnd');
  const after = '# Anchor\n\n\n**Changed**\n\n\n\nEnd\n\n__Last__';
  expectBody(doc, post(after), after.replace('__Last__', '**Last**'));
});

test('a new mixed container has one blank line per boundary even after repeated saves', () => {
  const content =
    '<!-- wp:group -->\n<div class="wp-block-group">\n\nOne\n\nTwo\n\nThree\n\n</div>\n<!-- /wp:group -->';
  const editor = post(content)
    .replaceAll('>\n\n<!-- wp:paragraph', '><!-- wp:paragraph')
    .replace('\n\n</div>', '</div>');
  expectBody(parse('Start'), editor, content);
  expectBody(parse(content), editor, content);
});
