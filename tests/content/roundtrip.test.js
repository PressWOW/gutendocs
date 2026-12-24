import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';
import { verifyDocumentRoundTrip, verifyRoundTrip } from '../../src/content/roundtrip.js';

const registry = discoverBlocks();

function parseWithBlocks(source, file = 'docs/pages/sample.md') {
  const buf = Buffer.isBuffer(source) ? source : Buffer.from(source, 'utf8');
  return parseDocument(buf, {
    path: file,
    directives: registry.directives,
    fencedCode: registry.fencedCode,
  });
}

test('verifyRoundTrip aliases verifyDocumentRoundTrip and passes rich mixed Markdown, directives, tables, code, and Gutenberg blocks', () => {
  assert.strictEqual(verifyRoundTrip, verifyDocumentRoundTrip);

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
    assert.match(diags[0].message, /synced patterns and database references/i);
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
