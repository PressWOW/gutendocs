import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

const header = '---\ntitle: Test\n---\n';
const parse = (body) => parseDocument(Buffer.from(header + body));
const save = (doc, postContent) => serializeDocument(doc, { postContent }).toString();
const blocks = (doc) => doc.postContent.split('\n\n');

test('byte spans and edits preserve BOM, CRLF, indentation, escaped text and final newline state', () => {
  for (const ending of ['', '\r\n', '\r\n\r\n']) {
    const source =
      '\uFEFF---\r\ntitle: Café # note\r\n---\r\n\r\n😃 ä\r\n\r\n\r\n  A __small__ change \\*\r\n\r\n+ One\r\n+ Two' +
      ending;
    const doc = parseDocument(Buffer.from(source));
    const span = doc.spans.body.children[1];
    assert.equal(doc.buffer.subarray(span.start, span.end).toString(), 'A __small__ change \\*');
    assert.strictEqual(serializeDocument(doc), doc.buffer);
    assert.deepEqual(
      serializeDocument(doc, { postContent: doc.postContent.replace('small', 'größer') }),
      Buffer.from(source.replace('small', 'größer')),
    );
  }
});

test('stable duplicate matches and moved subtrees preserve original syntax and independent separators', () => {
  const doc = parse('__Same__\n\n\n**Same**\n\nHeading\n=======\n\n\n\n+ One\n+ Two\n');
  const [first, second, heading] = blocks(doc);
  const list = doc.postContent.slice(doc.postContent.indexOf('<!-- wp:list -->'));
  assert.equal(
    save(doc, [heading, first, second, list].join('\n\n')),
    header + 'Heading\n=======\n\n\n__Same__\n\n**Same**\n\n\n\n+ One\n+ Two\n',
  );
  assert.equal(
    save(doc, [first, second.replace('Same', 'New'), heading, list].join('\n\n')),
    doc.buffer.toString().replace('**Same**', '**New**'),
  );
});

test('list moves and edits keep markers, sublists and indentation', () => {
  const doc = parse('1)  Alpha\n    + nested\n1)  Beta\n1)  Gamma\n');
  const beta = '<!-- wp:list-item -->\n<li>Beta</li>\n<!-- /wp:list-item -->';
  const gamma = beta.replace('Beta', 'Gamma');
  const reordered = doc.postContent.replace(beta + '\n\n' + gamma, gamma + '\n\n' + beta);
  assert.equal(save(doc, reordered), header + '1)  Alpha\n    + nested\n1)  Gamma\n1)  Beta\n');
  assert.equal(
    save(doc, reordered.replace('nested', 'inner')),
    header + '1)  Alpha\n    + inner\n1)  Gamma\n1)  Beta\n',
  );
});

test('new and deleted blocks, verified Markdown and fallback preserve surrounding content', () => {
  const doc = parse('First\n\nEnd\n');
  const [first, end] = blocks(doc);
  const middle = parse('### New **bold**').postContent;
  assert.equal(save(doc, [first, middle, end].join('\n\n')), header + 'First\n\n### New **bold**\n\nEnd\n');
  assert.equal(save(doc, end), header + 'End\n');
  const rich =
    '<!-- wp:paragraph {"className":"special"} -->\n<p class="special">Styled</p>\n<!-- /wp:paragraph -->';
  assert.equal(save(doc, rich + '\n\n' + end), header + rich + '\n\nEnd\n');
  const group = '<!-- wp:group -->\n<div class="wp-block-group">' + middle + '</div>\n<!-- /wp:group -->';
  assert.match(save(doc, group), /<div class="wp-block-group">\n\n### New \*\*bold\*\*\n\n<\/div>/);
});

test('full-file verification refuses a merge of neighboring lists', () => {
  const doc = parse('- First\n\nBreak\n\n- Second');
  const postContent = doc.postContent.replace(parse('Break').postContent + '\n\n', '');
  assert.throws(() => save(doc, postContent), /adjacent blocks/);
});

test('editor whitespace normalization around inner blocks is a no-op', () => {
  const doc = parse('<!-- wp:group -->\n<div class="wp-block-group">\n\nHello\n\n</div>\n<!-- /wp:group -->');
  assert.strictEqual(
    serializeDocument(doc, { postContent: doc.postContent.replaceAll('\n\n', '') }),
    doc.buffer,
  );
});

test('editing the first duplicate leaves the second occurrence untouched', () => {
  const doc = parse('__Same__\n\n**Same**');
  assert.equal(save(doc, doc.postContent.replace('Same', 'New')), header + '__New__\n\n**Same**');
});

test('list insertions and deletions use neighboring syntax', () => {
  const doc = parse('+  One\n+  Two');
  assert.equal(save(doc, parse('- One\n- New\n- Two').postContent), header + '+  One\n+  New\n+  Two');
  assert.equal(save(doc, parse('- Two').postContent), header + '+  Two');
});

test('new inline formatting uses Markdown and preserves list conventions', () => {
  for (const body of ['Before here', '+  Before here\n+  Other', '> Before here']) {
    const doc = parse(body);
    assert.equal(
      save(doc, doc.postContent.replace('Before', '<strong>Before</strong>')),
      header + body.replace('Before', '**Before**'),
    );
  }
});

test('new directives use deterministic attributes and longer outer delimiters', () => {
  const doc = parseDocument(Buffer.from(header), { directives: { note: 'gd/note' } });
  const nested =
    '<!-- wp:gd/note {"z":1,"a":2} -->\n<!-- wp:gd/note {"title":"Inner"} -->\n' +
    parse('Hi').postContent +
    '\n<!-- /wp:gd/note -->\n<!-- /wp:gd/note -->';
  assert.equal(save(doc, nested), header + '::::note {"a":2,"z":1}\n:::note[Inner]\nHi\n:::\n::::\n');
});

test('inferred H1 body edits add/remove blocks cleanly without duplicating or altering H1 bytes', () => {
  const h1Only = parseDocument(Buffer.from('# Title Only\n'), { path: 'docs/pages/only.md' });
  assert.equal(h1Only.postContent, '');
  const added = serializeDocument(h1Only, {
    postContent: '<!-- wp:paragraph -->\n<p>Added paragraph.</p>\n<!-- /wp:paragraph -->',
  });
  assert.equal(added.toString(), '# Title Only\n\nAdded paragraph.\n');

  const withBody = parseDocument(added, { path: 'docs/pages/only.md' });
  const cleared = serializeDocument(withBody, { postContent: '' });
  assert.equal(cleared.toString(), '# Title Only\n');
});

test('bare Classic block (core/freeform) saves, no-ops, edits, reverses preview URLs, and rejects non-element gaps', () => {
  // First, middle, last positions + multiple tags + multiline wrapper with adjacent Markdown preserved verbatim
  const base = parse('__First__\n\n**Last**\n');
  const [first, last] = blocks(base);
  const multiTag = '<p>Classic one</p>\n<p>Classic two</p>';
  const multiLineWrap = '<div>\n  <p>**Literal** wrapper</p>\n</div>';

  assert.equal(
    save(base, [multiTag, first, last].join('\n\n')),
    header + `<!-- wp:freeform -->\n${multiTag}\n<!-- /wp:freeform -->\n\n__First__\n\n**Last**\n`,
  );
  assert.equal(
    save(base, [first, multiLineWrap, last].join('\n\n')),
    header + `__First__\n\n<!-- wp:freeform -->\n${multiLineWrap}\n<!-- /wp:freeform -->\n\n**Last**\n`,
  );
  assert.equal(
    save(base, [first, last, multiTag].join('\n\n')),
    header + `__First__\n\n**Last**\n\n<!-- wp:freeform -->\n${multiTag}\n<!-- /wp:freeform -->\n`,
  );

  // Explicit wp:freeform <-> bare HTML submission is an exact Buffer identity no-op (including CRLF + multiline wrapper)
  const explicitSource =
    '---\r\ntitle: Classic\r\n---\r\n\r\n__Before__\r\n\r\n<!-- wp:freeform -->\r\n<div>\r\n  <p>Keep **raw**</p>\r\n</div>\r\n<!-- /wp:freeform -->\r\n\r\n**After**\r\n';
  const explicitDoc = parseDocument(Buffer.from(explicitSource), { path: 'docs/pages/classic.md' });
  const bareSubmitted = explicitDoc.postContent.replace(
    '<!-- wp:freeform -->\n<div>\n  <p>Keep **raw**</p>\n</div>\n<!-- /wp:freeform -->',
    '<div>\n  <p>Keep **raw**</p>\n</div>',
  );
  assert.strictEqual(serializeDocument(explicitDoc, { postContent: bareSubmitted }), explicitDoc.buffer);
  assert.strictEqual(serializeDocument(explicitDoc), explicitDoc.buffer);

  // Editing bare Classic block preserves surrounding CRLF Markdown verbatim
  const editedClassic = serializeDocument(explicitDoc, {
    postContent: bareSubmitted.replace('Keep **raw**', 'Updated **raw**'),
  });
  assert.equal(editedClassic.toString(), explicitSource.replace('Keep **raw**', 'Updated **raw**'));

  // H1-origin document accepts bare Classic block without altering H1 bytes
  const h1Doc = parseDocument(Buffer.from('# Classic Title\n\nIntro paragraph.\n'), { path: 'docs/pages/h1-classic.md' });
  const h1WithClassic = serializeDocument(h1Doc, {
    postContent: `${h1Doc.postContent}\n\n<p>Legacy note</p>`,
  });
  assert.equal(
    h1WithClassic.toString(),
    '# Classic Title\n\nIntro paragraph.\n\n<!-- wp:freeform -->\n<p>Legacy note</p>\n<!-- /wp:freeform -->\n',
  );

  // Preview URL reversal works on bare Classic block HTML
  const previewSource =
    '---\ntitle: Media Classic\n---\n\n<!-- wp:freeform -->\n<p><a href="other.md">Other</a> <img src="pic.png" alt="Pic"></p>\n<!-- /wp:freeform -->\n';
  const previewDoc = parseDocument(Buffer.from(previewSource), {
    path: 'docs/pages/media-classic.md',
    resolveAssetUrl: (url, _file, target) => `/preview/${target}`,
  });
  assert.match(previewDoc.postContent, /href="\/preview\/docs\/pages\/other\.md"/);
  assert.match(previewDoc.postContent, /src="\/preview\/docs\/pages\/pic\.png"/);
  const barePreviewEdit = previewDoc.postContent
    .replace('<!-- wp:freeform -->\n', '')
    .replace('\n<!-- /wp:freeform -->', '')
    .replace('>Other<', '>Updated<');
  assert.equal(
    serializeDocument(previewDoc, { postContent: barePreviewEdit }).toString(),
    previewSource.replace('>Other<', '>Updated<'),
  );

  // Reject plain text, comment-only, stray text outside elements, malformed tag-only, and broken Gutenberg delimiters
  for (const invalid of [
    'plain text only',
    '<!-- comment only -->',
    'stray <p>text</p>',
    '<p>text</p> trailing',
    '</p>',
    '<div',
    '<>',
    '<p>ok</p><bad',
    '<!-- wp:paragraph {oops} -->\n<p>bad</p>\n<!-- /wp:paragraph -->',
    '<!-- /wp:group -->',
  ]) {
    assert.throws(() => save(base, invalid), SyntaxError, `Expected rejection for ${JSON.stringify(invalid)}`);
  }
});

test('GD-78: plain Media Library core/image simplifies to clean Markdown while preserving styled, linked, captioned, gallery, and raw blocks', () => {
  const base = parse('Intro.\n');
  const [intro] = blocks(base);

  // 1. Plain Media Library insertion (disposable id + sizeSlug + linkDestination + wp-image-*) -> clean Markdown
  const plainFull =
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"none"} -->\n' +
    '<figure class="wp-block-image size-full"><img src="./assets/diagram.png" alt="Architecture" class="wp-image-42"/></figure>\n' +
    '<!-- /wp:image -->';
  assert.equal(
    save(base, [intro, plainFull].join('\n\n')),
    header + 'Intro.\n\n![Architecture](./assets/diagram.png)\n',
  );

  // Large sizeSlug + title attribute and empty alt also simplify cleanly
  const plainLargeTitle =
    '<!-- wp:image {"id":99,"sizeSlug":"large","linkDestination":"none"} -->\n' +
    '<figure class="wp-block-image size-large"><img src="./assets/chart.svg" alt="Chart" title="Q4" class="wp-image-99"/></figure>\n' +
    '<!-- /wp:image -->';
  assert.equal(
    save(base, [intro, plainLargeTitle].join('\n\n')),
    header + 'Intro.\n\n![Chart](./assets/chart.svg "Q4")\n',
  );
  const plainEmptyAlt =
    '<!-- wp:image {"id":100,"sizeSlug":"full","linkDestination":"none"} -->\n' +
    '<figure class="wp-block-image size-full"><img src="./assets/icon.png" alt="" class="wp-image-100"/></figure>\n' +
    '<!-- /wp:image -->';
  assert.equal(
    save(base, [intro, plainEmptyAlt].join('\n\n')),
    header + 'Intro.\n\n![](./assets/icon.png)\n',
  );

  // 2. Non-plain images (lightbox, caption, width, align, className, linked) must preserve exact block attributes & markup
  const preservedCases = [
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"none","lightbox":{"enabled":true}} -->\n' +
      '<figure class="wp-block-image size-full"><img src="./assets/diagram.png" alt="Zoom" class="wp-image-42"/></figure>\n' +
      '<!-- /wp:image -->',
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"none"} -->\n' +
      '<figure class="wp-block-image size-full"><img src="./assets/diagram.png" alt="Cap" class="wp-image-42"/><figcaption class="wp-element-caption">Figure 1</figcaption></figure>\n' +
      '<!-- /wp:image -->',
    '<!-- wp:image {"id":42,"width":"300px","sizeSlug":"full","linkDestination":"none"} -->\n' +
      '<figure class="wp-block-image size-full is-resized"><img src="./assets/diagram.png" alt="Sized" class="wp-image-42" style="width:300px"/></figure>\n' +
      '<!-- /wp:image -->',
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"none","align":"wide","className":"custom-frame"} -->\n' +
      '<figure class="wp-block-image alignwide size-full custom-frame"><img src="./assets/diagram.png" alt="Wide" class="wp-image-42"/></figure>\n' +
      '<!-- /wp:image -->',
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"custom"} -->\n' +
      '<figure class="wp-block-image size-full"><a href="https://example.com"><img src="./assets/diagram.png" alt="Link" class="wp-image-42"/></a></figure>\n' +
      '<!-- /wp:image -->',
    '<!-- wp:image {"id":42,"sizeSlug":"full","linkDestination":"media"} -->\n' +
      '<figure class="wp-block-image size-full"><a href="./assets/diagram.png"><img src="./assets/diagram.png" alt="MediaLink" class="wp-image-42"/></a></figure>\n' +
      '<!-- /wp:image -->',
  ];
  for (const rawBlock of preservedCases) {
    assert.equal(save(base, [intro, rawBlock].join('\n\n')), header + 'Intro.\n\n' + rawBlock + '\n');
  }

  // 3. Images inside core/gallery stay Gutenberg inner blocks (never flattened to Markdown)
  const gallery =
    '<!-- wp:gallery {"linkTo":"none"} -->\n' +
    '<figure class="wp-block-gallery has-nested-images columns-default is-cropped">\n\n' +
    '<!-- wp:image {"id":42,"sizeSlug":"large","linkDestination":"none"} -->\n' +
    '<figure class="wp-block-image size-large"><img src="./assets/diagram.png" alt="G1" class="wp-image-42"/></figure>\n' +
    '<!-- /wp:image -->\n\n</figure>\n' +
    '<!-- /wp:gallery -->';
  assert.equal(save(base, [intro, gallery].join('\n\n')), header + 'Intro.\n\n' + gallery + '\n');

  // 4. Pre-existing raw <!-- wp:image --> block in Markdown stays raw when edited
  const rawExistingSource =
    header +
    '<!-- wp:image {"id":7,"sizeSlug":"full","linkDestination":"none"} -->\n' +
    '<figure class="wp-block-image size-full"><img src="./assets/old.png" alt="Old" class="wp-image-7"/></figure>\n' +
    '<!-- /wp:image -->\n';
  const rawDoc = parseDocument(Buffer.from(rawExistingSource));
  assert.equal(
    save(rawDoc, rawDoc.postContent.replace('alt="Old"', 'alt="Edited"')),
    rawExistingSource.replace('alt="Old"', 'alt="Edited"'),
  );
});
