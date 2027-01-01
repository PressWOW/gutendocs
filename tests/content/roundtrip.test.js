import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { verifyDocumentRoundTrip } from '../../src/content/roundtrip.js';

const registry = discoverBlocks();

function parseWithBlocks(source, file = 'docs/pages/sample.md') {
  const buf = Buffer.isBuffer(source) ? source : Buffer.from(source, 'utf8');
  return parseDocument(buf, {
    path: file,
    directives: registry.directives,
    fencedCode: registry.fencedCode,
  });
}

test('verifyDocumentRoundTrip passes rich mixed Markdown, directives, tables, code, and Gutenberg blocks', () => {
  const mixedSource = [
    '---',
    'title: Mixed Guide',
    'order: 10',
    'status: publish',
    '---',
    '',
    '## Overview',
    '',
    'Read the **docs**, *carefully*, with `inline()` and [a link](install.md) or [a ref][ref-id].',
    '',
    '[ref-id]: guide/start.md',
    '',
    '- alpha',
    '  - nested',
    '- beta',
    '',
    '> Quoted note.',
    '',
    '| Key | Value |',
    '|:----|------:|',
    '| env | prod |',
    '',
    '![Diagram](diagram.svg)',
    '',
    '---',
    '',
    '```js',
    'console.log("plain");',
    '```',
    '',
    '```ts title="app.ts"',
    'export const ok = true;',
    '```',
    '',
    '::::::note[Setup Guide]',
    ':::::tabs',
    '::::tab {"key":"sh","label":"Unix"}',
    ':::steps',
    '1. Install dependencies.',
    '2. Run tests.',
    ':::',
    '::::',
    '::::tab {"key":"ps","label":"Windows"}',
    'Run `npm test`.',
    '::::',
    ':::::',
    '::::::',
    '',
    ':::tip',
    'Short tip body.',
    ':::',
    '',
    '::::cards',
    ':::card {"href":"index.md","title":"Home"}',
    'Back to *home*.',
    ':::',
    '::::',
    '',
    ':::since {"version":"1.1"}',
    ':::',
    '',
    '<!-- wp:group {"layout":{"type":"constrained"}} -->',
    '<div class="wp-block-group">',
    '',
    'Inside **group** block.',
    '',
    '</div>',
    '<!-- /wp:group -->',
    '',
    '<!-- wp:vendor/card -->',
    '<div>',
    '<span>**Literal**</span>',
    '</div>',
    '<!-- /wp:vendor/card -->',
    '',
  ].join('\n');

  const doc = parseWithBlocks(mixedSource);
  const originalCopy = Buffer.from(doc.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.deepEqual(doc.buffer, originalCopy);

  // BOM + CRLF + unknown YAML + comments
  const bomCrlf =
    '\uFEFF---\r\n' +
    'customKey: keep-me # comment\r\n' +
    "title: 'Café' # note\r\n" +
    '---\r\n' +
    '\r\n' +
    'Hello **world**.\r\n';
  const bomDoc = parseWithBlocks(bomCrlf, 'docs/pages/bom.md');
  assert.deepEqual(verifyDocumentRoundTrip(bomDoc), []);

  // Empty-body frontmatter-only document
  const emptyBodyDoc = parseWithBlocks('---\ntitle: Empty\n---\n', 'docs/pages/empty.md');
  assert.deepEqual(verifyDocumentRoundTrip(emptyBodyDoc), []);
});

test('verifyDocumentRoundTrip exercises real inverse conversion and catches divergent tree and no-op byte drift independently', () => {
  const source = [
    '---',
    'title: Two Paragraphs',
    '---',
    '',
    'First paragraph.',
    '',
    'Second paragraph.',
    '',
  ].join('\n');
  const doc = parseWithBlocks(source, 'docs/pages/two.md');

  // 1. Track calls to prove BOTH inverse (fresh empty baseline) AND no-op (doc) run
  const calls = [];
  const trackingSerialize = (targetDoc, options) => {
    calls.push({ isOriginalDoc: targetDoc === doc, hasPostContent: options?.postContent !== undefined });
    return serializeDocument(targetDoc, options);
  };
  assert.deepEqual(verifyDocumentRoundTrip(doc, { serializeDocument: trackingSerialize }), []);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].isOriginalDoc, false, 'inverse step must serialize against a fresh empty baseline');
  assert.equal(calls[0].hasPostContent, true, 'inverse step must supply doc.postContent');
  assert.equal(calls[1].isOriginalDoc, true, 'no-op step must serialize the original doc snapshot');
  assert.equal(calls[1].hasPostContent, false, 'no-op step must not pass postContent override');

  // 2. Divergent inverse conversion -> roundtrip-mismatch pointing to line 7 (no noop drift)
  const divergentSerialize = (targetDoc, options) => {
    if (targetDoc !== doc && options?.postContent !== undefined) {
      return Buffer.from(source.replace('Second paragraph.', 'Altered paragraph.'), 'utf8');
    }
    return doc.buffer;
  };
  const mismatchDiags = verifyDocumentRoundTrip(doc, { serializeDocument: divergentSerialize });
  assert.equal(mismatchDiags.length, 1);
  assert.equal(mismatchDiags[0].severity, 'error');
  assert.equal(mismatchDiags[0].code, 'roundtrip-mismatch');
  assert.equal(mismatchDiags[0].file, 'docs/pages/two.md');
  assert.equal(mismatchDiags[0].line, 7);
  assert.equal(mismatchDiags[0].column, 1);
  assert.match(mismatchDiags[0].message, /different block tree/i);
  assert.ok(mismatchDiags[0].fix);

  // 3. No-op byte drift while inverse passes -> roundtrip-noop-drift only
  const driftSerialize = (targetDoc, options) => {
    if (targetDoc !== doc && options?.postContent !== undefined) {
      return serializeDocument(targetDoc, options);
    }
    return Buffer.concat([doc.buffer, Buffer.from('\n', 'utf8')]);
  };
  const driftDiags = verifyDocumentRoundTrip(doc, { serializeDocument: driftSerialize });
  assert.equal(driftDiags.length, 1);
  assert.equal(driftDiags[0].severity, 'error');
  assert.equal(driftDiags[0].code, 'roundtrip-noop-drift');
  assert.equal(driftDiags[0].line, 1);
  assert.match(driftDiags[0].message, /No-op serialization modified source bytes/i);

  // 4. Throwing no-op serialization -> roundtrip-noop-drift
  const throwNoopSerialize = (targetDoc, options) => {
    if (targetDoc !== doc && options?.postContent !== undefined) {
      return serializeDocument(targetDoc, options);
    }
    throw Object.assign(new Error('No-op boom'), { line: 3 });
  };
  const throwNoopDiags = verifyDocumentRoundTrip(doc, { serializeDocument: throwNoopSerialize });
  assert.equal(throwNoopDiags.length, 1);
  assert.equal(throwNoopDiags[0].code, 'roundtrip-noop-drift');
  assert.equal(throwNoopDiags[0].line, 3);
  assert.match(throwNoopDiags[0].message, /No-op boom/);
});

test('synced patterns (core/block) and DB navigation refs emit a single roundtrip-mismatch at the source .md line', () => {
  for (const [file, source, expectedLine] of [
    ['docs/pages/synced-pattern.md', '---\ntitle: Ref Block\n---\n\n<!-- wp:block {"ref":42} /-->\n', 5],
    ['docs/pages/db-nav.md', '---\ntitle: Ref Block\n---\n\n<!-- wp:navigation {"ref":7} /-->\n', 5],
    [
      'docs/pages/nested-ref.md',
      '---\ntitle: Nested Ref\n---\n\nIntro paragraph.\n\n:::note[Heads up]\n<!-- wp:block {"ref":99} /-->\n:::\n',
      8,
    ],
  ]) {
    const doc = parseWithBlocks(source, file);
    const diags = verifyDocumentRoundTrip(doc);
    assert.equal(
      diags.length,
      1,
      `expected exactly one diagnostic (no duplicate roundtrip-noop-drift) for ${file}, got ${JSON.stringify(diags)}`,
    );
    assert.equal(diags[0].severity, 'error');
    assert.equal(diags[0].code, 'roundtrip-mismatch');
    assert.equal(diags[0].file, file);
    assert.equal(diags[0].line, expectedLine, `expected source .md line ${expectedLine} for ${file}`);
    assert.match(diags[0].message, /synced pattern|database navigation reference/i);
    assert.ok(diags[0].fix);
  }
});

test('GD-14 authored vs metadata split avoids false failures and catches real authored drift', () => {
  const source = '---\ntitle: Guide\n---\n\nHello.\n';
  const baseDoc = parseWithBlocks(source, 'docs/pages/guide.md');

  const docWithAuthored = {
    ...baseDoc,
    authored: { title: 'Guide' },
    metadata: { title: 'Guide', order: 0, status: 'publish', feed: true },
  };

  // Same authored frontmatter, different inherited metadata on reparse -> pass
  const sameAuthoredParse = (buf, opts) => {
    const parsed = parseDocument(buf, opts);
    return {
      ...parsed,
      authored: { title: 'Guide' },
    };
  };
  assert.deepEqual(
    verifyDocumentRoundTrip(docWithAuthored, { parseDocument: sameAuthoredParse }),
    [],
  );

  // Changed authored frontmatter while block tree matches -> roundtrip-mismatch
  const changedAuthoredParse = (buf, opts) => {
    const parsed = parseDocument(buf, opts);
    return {
      ...parsed,
      authored: { title: 'Guide', feed: false },
    };
  };
  const diags = verifyDocumentRoundTrip(docWithAuthored, { parseDocument: changedAuthoredParse });
  assert.equal(diags.length, 1);
  assert.equal(diags[0].code, 'roundtrip-mismatch');
  assert.equal(diags[0].line, 1);
  assert.match(diags[0].message, /authored frontmatter metadata/i);
});

test('verifyDocumentRoundTrip skips blocking metadata-invalid/parse-invalid/hasMetadataError documents and runs on warnings only', () => {
  const doc = parseWithBlocks('---\ntitle: Guarded\n---\n\nBody.\n', 'docs/pages/guarded.md');
  let serializeCalls = 0;
  const spySerialize = (targetDoc, opts) => {
    serializeCalls += 1;
    return serializeDocument(targetDoc, opts);
  };

  // Blocking metadata-invalid
  assert.deepEqual(
    verifyDocumentRoundTrip(
      { ...doc, diagnostics: [{ severity: 'error', code: 'metadata-invalid' }] },
      { serializeDocument: spySerialize },
    ),
    [],
  );
  // Blocking parse-invalid
  assert.deepEqual(
    verifyDocumentRoundTrip(
      { ...doc, diagnostics: [{ severity: 'error', code: 'parse-invalid' }] },
      { serializeDocument: spySerialize },
    ),
    [],
  );
  // Explicit hasMetadataError option
  assert.deepEqual(
    verifyDocumentRoundTrip(doc, { hasMetadataError: true, serializeDocument: spySerialize }),
    [],
  );
  assert.equal(serializeCalls, 0);

  // Warning-only diagnostics do NOT skip round-trip verification
  assert.deepEqual(
    verifyDocumentRoundTrip(
      { ...doc, diagnostics: [{ severity: 'warning', code: 'alias-link' }] },
      { serializeDocument: spySerialize },
    ),
    [],
  );
  assert.equal(serializeCalls, 2);
});

test('real GD-14 nested seo, featuredImage, feed, opaque YAML, comments, and omitted inherited fields round-trip cleanly', () => {
  const source = [
    '---',
    '# Top-level opaque comment',
    'title: Install Client',
    'customOpaque: keep-me # inline opaque comment',
    'seo:',
    '  title: Install the client',
    '  description: Set up your first project.',
    '  noindex: false',
    '  image: ./assets/social.png',
    'featuredImage: ./assets/hero.jpg',
    'feed: false',
    '---',
    '',
    '## Quickstart',
    '',
    'Run `gutendocs check` in CI.',
    '',
    ':::note[Zero WordPress]',
    'Validates offline without materializing inherited defaults.',
    ':::',
    '',
  ].join('\n');

  const doc = parseWithBlocks(source, 'docs/guides/install.md');
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);

  // Verify no-op serialization returns exact bytes and never materializes omitted order/status
  const noop = serializeDocument(doc);
  assert.equal(noop.equals(doc.buffer), true);
  assert.equal(Object.hasOwn(doc.authored, 'order'), false);
  assert.equal(Object.hasOwn(doc.authored, 'status'), false);
  assert.equal(doc.authored.feed, false);
  assert.equal(doc.authored.featuredImage, './assets/hero.jpg');
  assert.equal(doc.authored.seo.noindex, false);
});

test('GD-46 cards, core/columns cards, escaped titles, inline/block since, and CRLF backtick fences round-trip cleanly', () => {
  const source = [
    '---',
    'title: GD-46 Round-Trip',
    '---',
    '',
    ':::warning[Watch & <check>]',
    'Escaped callout title.',
    ':::',
    '',
    ':::card {"href":"../solo/","title":"Solo & <Card>"}',
    'Standalone card body.',
    ':::',
    '',
    '::::cards',
    ':::card {"href":"https://example.com/a","title":"Alpha & <A>"}',
    'First stacked card.',
    ':::',
    '',
    ':::card {"title":"Beta"}',
    'Second stacked card.',
    ':::',
    '::::',
    '',
    '<!-- wp:columns -->',
    '<div class="wp-block-columns">',
    '<!-- wp:column -->',
    '<div class="wp-block-column">',
    '<!-- wp:gutendocs/card {"title":"Left & <1>","href":"/left/"} -->',
    '<!-- wp:paragraph -->',
    '<p>Left column card.</p>',
    '<!-- /wp:paragraph -->',
    '<!-- /wp:gutendocs/card -->',
    '</div>',
    '<!-- /wp:column -->',
    '<!-- wp:column -->',
    '<div class="wp-block-column">',
    '<!-- wp:gutendocs/card {"title":"Right"} -->',
    '<!-- wp:paragraph -->',
    '<p>Right column card.</p>',
    '<!-- /wp:paragraph -->',
    '<!-- /wp:gutendocs/card -->',
    '</div>',
    '<!-- /wp:column -->',
    '</div>',
    '<!-- /wp:columns -->',
    '',
    '<!-- wp:paragraph -->',
    '<p>Added <!-- wp:gutendocs/since {"version":"v2.0"} /--> inline.</p>',
    '<!-- /wp:paragraph -->',
    '',
    ':::since {"version":"v2.1"}',
    'Standalone since body.',
    ':::',
    '',
    ':::since {"version":"v2.2"}',
    ':::',
    '',
    '````ts title="example.ts"',
    'const sample = "```";',
    '````',
    '',
  ].join('\r\n');

  const doc = parseWithBlocks(source, 'docs/pages/gd46-roundtrip.md');
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.equal(serializeDocument(doc).equals(doc.buffer), true);
});

test('inline gutendocs/since folds to gd-since-inline in core/paragraph and round-trips all edit shapes cleanly', () => {
  const source = [
    '---',
    'title: Inline Since Edits',
    '---',
    '',
    '<!-- wp:paragraph -->',
    '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> stays inline inside prose.</p>',
    '<!-- /wp:paragraph -->',
    '',
    '<!-- wp:paragraph -->',
    '<p>Extra attr <!-- wp:gutendocs/since {"version":"v1.5","extra":"keep"} /--> stays a child block.</p>',
    '<!-- /wp:paragraph -->',
    '',
    '<!-- wp:paragraph -->',
    '<p>Wrapped <!-- wp:gutendocs/since {"version":"v1.5"} --><span>v1.5</span><!-- /wp:gutendocs/since --> stays untouched.</p>',
    '<!-- /wp:paragraph -->',
    '',
    ':::since {"version":"v2.0"}',
    'Standalone body.',
    ':::',
    '',
    ':::since {"version":"v2.1"}',
    ':::',
    '',
  ].join('\r\n');

  const doc = parseWithBlocks(source, 'docs/pages/inline-since.md');
  const [inlinePara, extraAttrPara, wrappedPara, standaloneWithBody, standaloneEmpty] = doc.tree.children;

  // Normalizes only direct self-closing gutendocs/since with non-empty string version alone.
  assert.equal(inlinePara.name, 'core/paragraph');
  assert.equal(inlinePara.children.length, 0);
  assert.equal(
    inlinePara.parts.join(''),
    '<p>Inline badge <span class="gd-since-inline">v1.5</span> stays inline inside prose.</p>',
  );
  assert.equal(extraAttrPara.children.length, 1);
  assert.equal(extraAttrPara.children[0].name, 'gutendocs/since');
  assert.equal(wrappedPara.children.length, 1);
  assert.equal(wrappedPara.children[0].name, 'gutendocs/since');
  assert.equal(standaloneWithBody.name, 'gutendocs/since');
  assert.equal(standaloneEmpty.name, 'gutendocs/since');

  // Exact byte-for-byte no-op round-trip including CRLF.
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.equal(serializeDocument(doc).equals(doc.buffer), true);

  // 1. Edit left side only.
  const leftEdited = serializeDocument(doc, {
    postContent: doc.postContent.replace('Inline badge', 'Updated badge'),
  }).toString('utf8');
  assert.ok(
    leftEdited.includes(
      '<p>Updated badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> stays inline inside prose.</p>',
    ),
  );
  assert.ok(leftEdited.includes('\r\n'));

  // 2. Edit right side only.
  const rightEdited = serializeDocument(doc, {
    postContent: doc.postContent.replace('stays inline inside prose.', 'works inline everywhere.'),
  }).toString('utf8');
  assert.ok(
    rightEdited.includes(
      '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> works inline everywhere.</p>',
    ),
  );

  // 3. Edit BOTH sides of the badge in one save.
  const bothEdited = serializeDocument(doc, {
    postContent: doc.postContent
      .replace('Inline badge', 'Prefix edited')
      .replace('stays inline inside prose.', 'suffix also edited.'),
  }).toString('utf8');
  assert.ok(
    bothEdited.includes(
      '<!-- wp:paragraph -->\r\n<p>Prefix edited <!-- wp:gutendocs/since {"version":"v1.5"} /--> suffix also edited.</p>\r\n<!-- /wp:paragraph -->',
    ),
  );

  // 4. Edit version text itself (plain & with &, < entities).
  const verEdited = serializeDocument(doc, {
    postContent: doc.postContent.replace('<span class="gd-since-inline">v1.5</span>', '<span class="gd-since-inline">v1.6</span>'),
  }).toString('utf8');
  assert.ok(
    verEdited.includes(
      '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.6"} /--> stays inline inside prose.</p>',
    ),
  );

  const entityVerEdited = serializeDocument(doc, {
    postContent: doc.postContent.replace(
      '<span class="gd-since-inline">v1.5</span>',
      '<span class="gd-since-inline">v1.5 &amp; &lt;beta&gt;</span>',
    ),
  }).toString('utf8');
  assert.ok(
    entityVerEdited.includes('<!-- wp:gutendocs/since {"version":"v1.5 \\u0026 \\u003cbeta\\u003e"} /-->'),
  );
  const entityReparsed = parseWithBlocks(entityVerEdited, 'docs/pages/inline-since.md');
  assert.equal(
    entityReparsed.tree.children[0].parts.join(''),
    '<p>Inline badge <span class="gd-since-inline">v1.5 &amp; &lt;beta&gt;</span> stays inline inside prose.</p>',
  );

  // 5. Two inline badges in one paragraph edited on both sides.
  const twoSource = [
    '---',
    'title: Two Badges',
    '---',
    '',
    '<!-- wp:paragraph -->',
    '<p>From <!-- wp:gutendocs/since {"version":"v1.0"} /--> to <!-- wp:gutendocs/since {"version":"v2.0"} /--> now.</p>',
    '<!-- /wp:paragraph -->',
    '',
  ].join('\n');
  const twoDoc = parseWithBlocks(twoSource, 'docs/pages/two-badges.md');
  assert.equal(twoDoc.tree.children[0].children.length, 0);
  assert.equal(
    twoDoc.tree.children[0].parts.join(''),
    '<p>From <span class="gd-since-inline">v1.0</span> to <span class="gd-since-inline">v2.0</span> now.</p>',
  );
  const twoEdited = serializeDocument(twoDoc, {
    postContent: twoDoc.postContent.replace('From', 'Since').replace('now.', 'today.'),
  }).toString('utf8');
  assert.ok(
    twoEdited.includes(
      '<!-- wp:paragraph -->\n<p>Since <!-- wp:gutendocs/since {"version":"v1.0"} /--> to <!-- wp:gutendocs/since {"version":"v2.0"} /--> today.</p>\n<!-- /wp:paragraph -->',
    ),
  );
  assert.equal(parseWithBlocks(twoEdited, 'docs/pages/two-badges.md').postContent, twoDoc.postContent.replace('From', 'Since').replace('now.', 'today.'));
});

test('inline gutendocs/since edge cases: consecutive, leading/trailing, quotes/slashes/comment-close, p attrs, nested bold, empty/multi-class spans', () => {
  const edgeSource = [
    '---',
    'title: Inline Since Edge Cases',
    '---',
    '',
    '<!-- wp:paragraph {"align":"center"} -->',
    '<p class="has-text-align-center"><!-- wp:gutendocs/since {"version":"v1"} /--><!-- wp:gutendocs/since {"version":"v2"} /--> <strong>Bold <!-- wp:gutendocs/since {"version":"v3"} /--></strong> <!-- wp:gutendocs/since {"version":"v4"} /--></p>',
    '<!-- /wp:paragraph -->',
    '',
    '<!-- wp:paragraph -->',
    '<p>Special <!-- wp:gutendocs/since {"version":"a \\u0022b\\u0022 \\u005c \\u002d\\u002d\\u003e c"} /--> end.</p>',
    '<!-- /wp:paragraph -->',
    '',
    '<!-- wp:paragraph -->',
    '<p>Multi <span class="gd-since-inline extra">keep</span> and empty <!-- wp:gutendocs/since {"version":""} /--> stay intact.</p>',
    '<!-- /wp:paragraph -->',
    '',
  ].join('\n');

  const doc = parseWithBlocks(edgeSource, 'docs/pages/inline-since-edges.md');
  const [alignedPara, specialPara, multiPara] = doc.tree.children;

  // Consecutive, leading, trailing, nested bold, and paragraph attributes all fold cleanly.
  assert.equal(alignedPara.children.length, 0);
  assert.equal(
    alignedPara.parts.join(''),
    '<p class="has-text-align-center"><span class="gd-since-inline">v1</span><span class="gd-since-inline">v2</span> <strong>Bold <span class="gd-since-inline">v3</span></strong> <span class="gd-since-inline">v4</span></p>',
  );
  // Quotes, backslash, and --> escape safely in folded HTML.
  assert.equal(specialPara.children.length, 0);
  assert.equal(
    specialPara.parts.join(''),
    '<p>Special <span class="gd-since-inline">a "b" \\ --&gt; c</span> end.</p>',
  );
  // Empty version does NOT fold into gd-since-inline; multi-class span stays untouched.
  assert.equal(multiPara.children.length, 1);
  assert.equal(multiPara.children[0].name, 'gutendocs/since');
  assert.equal(multiPara.children[0].attrs.version, '');

  // Exact byte-for-byte no-op round-trip.
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.equal(serializeDocument(doc).equals(doc.buffer), true);

  // Two-side edit on attributed paragraph with consecutive + nested bold + trailing badges.
  const alignedEdited = serializeDocument(doc, {
    postContent: doc.postContent
      .replace('>v1<', '>v1.1<')
      .replace('Bold ', 'Strong ')
      .replace('>v4<', '>v4.1<'),
  }).toString('utf8');
  assert.ok(
    alignedEdited.includes(
      '<!-- wp:paragraph {"align":"center"} -->\n<p class="has-text-align-center"><!-- wp:gutendocs/since {"version":"v1.1"} /--><!-- wp:gutendocs/since {"version":"v2"} /--> <strong>Strong <!-- wp:gutendocs/since {"version":"v3"} /--></strong> <!-- wp:gutendocs/since {"version":"v4.1"} /--></p>\n<!-- /wp:paragraph -->',
    ),
  );

  // Edit special version containing quotes, backslash, and --> on both sides of paragraph.
  const specialEdited = serializeDocument(doc, {
    postContent: doc.postContent
      .replace('Special ', 'Start ')
      .replace('a "b" \\ --&gt; c', 'x "y" \\ --&gt; z')
      .replace(' end.', ' done.'),
  }).toString('utf8');
  assert.ok(
    specialEdited.includes(
      '<!-- wp:paragraph -->\n<p>Start <!-- wp:gutendocs/since {"version":"x \\u0022y\\u0022 \\u005c \\u002d\\u002d\\u003e z"} /--> done.</p>\n<!-- /wp:paragraph -->',
    ),
  );
  assert.equal(
    parseWithBlocks(specialEdited, 'docs/pages/inline-since-edges.md').tree.children[1].parts.join(''),
    '<p>Start <span class="gd-since-inline">x "y" \\ --&gt; z</span> done.</p>',
  );

  // Deleting badge text cleanly (empty span or removed span) never corrupts or crashes.
  const clearedSpan = serializeDocument(doc, {
    postContent: doc.postContent.replace(
      '<span class="gd-since-inline">a "b" \\ --&gt; c</span>',
      '<span class="gd-since-inline"></span>',
    ),
  }).toString('utf8');
  assert.ok(clearedSpan.includes('<span class="gd-since-inline"></span>'));
  assert.ok(!clearedSpan.includes('{"version":""} /--> end.'));

  const removedSpan = serializeDocument(doc, {
    postContent: doc.postContent.replace(
      'Special <span class="gd-since-inline">a "b" \\ --&gt; c</span> end.',
      'Plain text now.',
    ),
  }).toString('utf8');
  assert.ok(removedSpan.includes('\nPlain text now.\n'));
});

test('explicit wp:freeform (multiline HTML wrapper & multiple tags) and footnotes round-trip cleanly with bare-HTML no-op identity', () => {
  const source = [
    '---',
    'title: Classic & Footnotes',
    'footnotes: \'[{"id":"fn-1","content":"See <em>Appendix A</em>."}]\'',
    '---',
    '',
    'Intro paragraph with **Markdown**.',
    '',
    '<!-- wp:freeform -->',
    '<div>',
    '  <p>Classic **literal** wrapper</p>',
    '</div>',
    '<p>Second classic tag</p>',
    '<!-- /wp:freeform -->',
    '',
    '<!-- wp:footnotes /-->',
    '',
  ].join('\r\n');

  const doc = parseWithBlocks(source, 'docs/pages/classic-footnotes.md');
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.strictEqual(serializeDocument(doc), doc.buffer);

  // Bare HTML submitted by Gutenberg for the freeform block still matches byte-for-byte
  const barePostContent = doc.postContent
    .replace('<!-- wp:freeform -->\n', '')
    .replace('\n<!-- /wp:freeform -->', '');
  assert.strictEqual(serializeDocument(doc, { postContent: barePostContent }), doc.buffer);
});

test('parseDocument exposes doc.spans as a lazy, cached, non-enumerable getter', () => {
  const doc = parseWithBlocks('---\ntitle: Lazy Spans\n---\n\nHello world.\n', 'docs/pages/lazy.md');
  const desc = Object.getOwnPropertyDescriptor(doc, 'spans');
  assert.equal(typeof desc?.get, 'function');
  assert.equal(desc.enumerable, false);
  assert.equal(Object.keys(doc).includes('spans'), false);
  const first = doc.spans;
  const second = doc.spans;
  assert.strictEqual(first, second);
  assert.equal(doc.buffer.subarray(first.metadata.title.start, first.metadata.title.end).toString(), 'Lazy Spans');
  assert.equal(doc.buffer.subarray(first.body.children[0].start, first.body.children[0].end).toString(), 'Hello world.');
});

test('GD-71: relative .md core/block refs (with overrides and mixed case) and inline core/navigation round-trip byte-for-byte', () => {
  const source = [
    '---',
    'title: Patterns and Navigation',
    '---',
    '',
    '<!-- wp:block {"ref":"../patterns/cta.md"} /-->',
    '',
    '<!-- wp:block {"ref":"../patterns/Shared/MyCTA.md","content":{"cta-heading":{"content":"Custom Promo"},"cta-btn":{"text":"Start","url":"./guide.md"}},"className":"promo-override"} /-->',
    '',
    '<!-- wp:navigation {"overlayMenu":"never","layout":{"type":"flex","justifyContent":"left"}} -->',
    '<!-- wp:navigation-link {"label":"Home","url":"./index.md"} /-->',
    '<!-- wp:navigation-submenu {"label":"Guides","url":"./Guides/QuickStart.md#install"} -->',
    '<!-- wp:navigation-link {"label":"Details","url":"./Guides/Details.md"} /-->',
    '<!-- /wp:navigation-submenu -->',
    '<!-- /wp:navigation -->',
    '',
  ].join('\n');

  const doc = parseWithBlocks(source, 'docs/pages/patterns-nav.md');
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.strictEqual(serializeDocument(doc), doc.buffer);

  // Editing an adjacent override attribute preserves untouched blocks and formatting
  const edited = serializeDocument(doc, {
    postContent: doc.postContent.replace('Custom Promo', 'Updated Promo'),
  }).toString('utf8');
  assert.ok(edited.includes('<!-- wp:block {"ref":"../patterns/cta.md"} /-->'));
  assert.ok(edited.includes('"ref":"../patterns/Shared/MyCTA.md"'));
  assert.ok(edited.includes('Updated Promo'));
  assert.ok(edited.includes('"url":"./Guides/QuickStart.md#install"'));
  assert.doesNotMatch(edited, /"id"\s*:/);

  // Non-numeric invalid core/block ref formats are also rejected at the source .md line
  for (const [label, badBlock] of [
    ['missing ref', '<!-- wp:block {} /-->'],
    ['absolute path', '<!-- wp:block {"ref":"/patterns/cta.md"} /-->'],
    ['remote URL', '<!-- wp:block {"ref":"https://example.com/cta.md"} /-->'],
    ['fragment in ref', '<!-- wp:block {"ref":"../patterns/cta.md#top"} /-->'],
    ['non-md extension', '<!-- wp:block {"ref":"../patterns/cta.html"} /-->'],
  ]) {
    const badDoc = parseWithBlocks(`---\ntitle: Bad Ref\n---\n\n${badBlock}\n`, 'docs/pages/bad-ref.md');
    const diags = verifyDocumentRoundTrip(badDoc);
    assert.equal(diags.length, 1, `expected 1 diagnostic for ${label}, got ${JSON.stringify(diags)}`);
    assert.equal(diags[0].code, 'roundtrip-mismatch', label);
    assert.equal(diags[0].line, 5, label);
    assert.match(diags[0].message, /relative \.md file path/i, label);
  }
});
