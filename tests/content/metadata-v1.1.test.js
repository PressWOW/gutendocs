import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../../src/config/index.js';
import {
  createMetadataRegistry,
  DEFAULT_METADATA_REGISTRY,
  exportBootstrapMetadataSchema,
  extractMetadataAssets,
  metadataLocation,
  normalizeAliasRoute,
  parseDocument,
  selectOverrides,
  serializeDocument,
  validateMetadataDiagnostics,
} from '../../src/content/index.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-meta-v11-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function parse(yaml, filePath = 'docs/pages/a.md', options = {}) {
  return parseDocument(Buffer.from(`---\n${yaml}\n---\nBody\n`), { path: filePath, ...options });
}

test('createMetadataRegistry enforces safety invariants and exportBootstrapMetadataSchema strips functions', () => {
  assert.throws(() => DEFAULT_METADATA_REGISTRY.set('x', {}), TypeError);
  assert.throws(() => DEFAULT_METADATA_REGISTRY.delete('title'), TypeError);
  assert.throws(() => DEFAULT_METADATA_REGISTRY.clear(), TypeError);

  const extended = createMetadataRegistry([
    {
      path: 'locale',
      type: 'string',
      scopes: ['entry', 'defaults'],
      binding: { kind: 'override', key: 'locale' },
      validate: (v) => v.toLowerCase(),
    },
    {
      path: 'plugin.badge',
      type: 'string',
      scopes: ['entry'],
      binding: { kind: 'override', key: 'plugin.badge' },
      panel: { group: 'seo', control: 'text', label: 'Badge' },
    },
  ]);
  assert.equal(extended.has('locale'), true);
  assert.equal(extended.has('plugin.badge'), true);

  const schema = exportBootstrapMetadataSchema(extended);
  assert.ok(Array.isArray(schema));
  assert.doesNotThrow(() => JSON.stringify(schema));
  assert.equal(schema.some((f) => typeof f.validate === 'function'), false);
  assert.equal(schema.find((f) => f.path === 'locale').validate, undefined);

  // Duplicate path
  assert.throws(
    () =>
      createMetadataRegistry([
        { path: 'seo.title', type: 'string', scopes: ['entry'], binding: { kind: 'override', key: 'altTitle' } },
      ]),
    /Duplicate metadata field path/,
  );

  // Conflicting prefixes in both directions
  assert.throws(
    () =>
      createMetadataRegistry([
        { path: 'seo', type: 'string', scopes: ['entry'], binding: { kind: 'override', key: 'seoRaw' } },
      ]),
    /Conflicting metadata field path prefix/,
  );
  assert.throws(
    () =>
      createMetadataRegistry([
        { path: 'seo.title.sub', type: 'string', scopes: ['entry'], binding: { kind: 'override', key: 'seoSub' } },
      ]),
    /Conflicting metadata field path prefix/,
  );

  // Unsafe property names
  for (const unsafe of ['__proto__', 'constructor', 'prototype', 'plugin.__proto__', 'plugin.constructor']) {
    assert.throws(
      () =>
        createMetadataRegistry([
          { path: unsafe, type: 'string', scopes: ['entry'], binding: { kind: 'override', key: 'safeKey' } },
        ]),
      /unsafe/i,
    );
  }

  // Duplicate bindings
  assert.throws(
    () =>
      createMetadataRegistry([
        { path: 'custom.title', type: 'string', scopes: ['entry'], binding: { kind: 'override', key: 'seo.title' } },
      ]),
    /Duplicate metadata binding/,
  );
  assert.throws(
    () =>
      createMetadataRegistry([
        { path: 'custom.nativeTitle', type: 'string', scopes: ['entry'], binding: { kind: 'native', key: 'title' } },
      ]),
    /Duplicate metadata binding/,
  );
});

test('selectOverrides extracts only sparse override leaves and normalizeAliasRoute enforces route rules', () => {
  const overrides = selectOverrides({
    title: 'Doc',
    order: 2,
    status: 'draft',
    featuredImage: './assets/hero.png',
    unknownKey: 'ignore-me',
    seo: {
      noindex: false,
    },
    feed: false,
    aliases: [],
  });

  assert.deepEqual(overrides, {
    seo: { noindex: false },
    feed: false,
    aliases: [],
  });
  assert.deepEqual(selectOverrides({ title: 'Only Native', order: 0, status: 'publish' }), {});

  assert.equal(normalizeAliasRoute('/guides/setup'), '/guides/setup/');
  assert.equal(normalizeAliasRoute('/guides/setup/'), '/guides/setup/');
  assert.equal(normalizeAliasRoute('/MixedCase/'), '/mixedcase/');
  assert.equal(normalizeAliasRoute('/'), '/');

  const reserved = ['assets', 'pagefind', 'sitemap.xml', 'robots.txt', 'feed.xml', 'posts/feed.xml', 'guides/feed.xml'];
  for (const bad of [
    '',
    '/has space/',
    '/bad\nline/',
    'https://example.org/old/',
    '//example.org/old/',
    'guides/setup/',
    '/back\\slash/',
    '/query?a=1',
    '/hash#top',
    '/wild/*',
    '/double//slash/',
    '/enc%2fslash/',
    '/enc%5cslash/',
    '/dot/./seg/',
    '/dot/../seg/',
    '/assets',
    '/assets/logo.png',
    '/pagefind',
    '/sitemap.xml',
    '/robots.txt',
    '/feed.xml',
    '/posts/feed.xml',
    '/guides/feed.xml',
  ]) {
    assert.throws(
      () => normalizeAliasRoute(bad, reserved),
      (err) => err instanceof SyntaxError && err.code === 'metadata-invalid',
      `Expected normalizeAliasRoute(${JSON.stringify(bad)}) to reject`,
    );
  }
});

test('validateMetadataDiagnostics collects all independent errors in deterministic order with exact locations', async () => {
  await withTempDir((dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Docs',
        postTypes: { guides: { type: 'guide', label: 'Guides' } },
      },
      { projectRoot: dir },
    );
    const guideDir = path.join(cfg.paths.docs, 'guides');
    mkdirSync(guideDir, { recursive: true });
    const filePath = path.join(guideDir, 'bad.md');
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-meta-out-'));

    try {
      writeFileSync(path.join(outsideDir, 'x.png'), 'x');
      symlinkSync(path.join(outsideDir, 'x.png'), path.join(guideDir, 'sym.png'));

      const source = [
        '---',
        'title: Bad Doc',
        'seo:',
        '  description: "<b>Not plain text</b>"',
        '  noindex: "yes"',
        '  image: ./sym.png',
        'featuredImage: ./missing.jpg',
        'feed: "nope"',
        'aliases:',
        '  - /sitemap.xml/',
        '  - /ok-route',
        '  - /ok-route/',
        '  - https://evil.example/old/',
        '---',
        'Body',
        '',
      ].join('\n');
      writeFileSync(filePath, source, 'utf8');

      const doc = parseDocument(Buffer.from(source), { path: filePath, collectDiagnostics: true });
      assert.deepEqual(metadataLocation(doc, 'seo.description'), { line: 4, column: 3 });
      assert.deepEqual(metadataLocation(doc, 'seo.image'), { line: 6, column: 3 });
      assert.deepEqual(metadataLocation(doc, 'aliases[0]'), { line: 10, column: 5 });
      assert.deepEqual(metadataLocation(doc, 'aliases[2]'), { line: 12, column: 5 });
      assert.deepEqual(metadataLocation(doc, 'seo.missingLeaf'), { line: 3, column: 1 });
      assert.deepEqual(metadataLocation(doc, 'nonexistent'), { line: 1, column: 1 });

      const assets = extractMetadataAssets(doc);
      assert.deepEqual(assets, [
        { field: 'featuredImage', rawPath: './missing.jpg', line: 7, column: 1 },
        { field: 'seo.image', rawPath: './sym.png', line: 6, column: 3 },
      ]);

      const diags = validateMetadataDiagnostics(doc, cfg);
      const keysAndCodes = diags.map((d) => ({ key: d.key, code: d.code, line: d.line }));

      assert.ok(keysAndCodes.some((d) => d.key === 'seo.description' && d.code === 'metadata-invalid' && d.line === 4));
      assert.ok(keysAndCodes.some((d) => d.key === 'seo.noindex' && d.code === 'metadata-invalid' && d.line === 5));
      assert.ok(keysAndCodes.some((d) => d.key === 'seo.image' && d.code === 'unsafe-asset' && d.line === 6));
      assert.ok(keysAndCodes.some((d) => d.key === 'featuredImage' && d.code === 'missing-asset' && d.line === 7));
      assert.ok(keysAndCodes.some((d) => d.key === 'feed' && d.code === 'metadata-invalid' && d.line === 8));
      assert.ok(keysAndCodes.some((d) => d.key === 'aliases[0]' && d.code === 'metadata-invalid' && d.line === 10));
      assert.ok(keysAndCodes.some((d) => d.key === 'aliases[2]' && d.code === 'metadata-invalid' && d.line === 12));
      assert.ok(keysAndCodes.some((d) => d.key === 'aliases[3]' && d.code === 'metadata-invalid' && d.line === 13));

      // Verify deterministic line sorting
      for (let i = 1; i < diags.length; i += 1) {
        assert.ok(diags[i - 1].line <= diags[i].line);
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('explicit false overrides, partial/full resets, container pruning, and opaque sibling preservation', () => {
  // Adding explicit false leaves
  const base = parse('title: Doc');
  const withFalse = serializeDocument(base, {
    metadata: { seo: { noindex: false }, feed: false },
  });
  assert.match(withFalse.toString(), /seo:\n  noindex: false\nfeed: false\n/);

  // Partial reset keeps sibling seo leaf
  const twoLeaves = parse('title: Doc\nseo:\n  title: Custom\n  description: Desc');
  const oneLeft = serializeDocument(twoLeaves, {
    metadata: { seo: { title: undefined } },
  });
  assert.equal(oneLeft.toString(), '---\ntitle: Doc\nseo:\n  description: Desc\n---\nBody\n');

  // Resetting last leaf when no opaque sibling exists prunes empty seo:
  const onlyOne = parse('title: Doc\nseo:\n  title: Custom');
  const pruned = serializeDocument(onlyOne, {
    metadata: { seo: { title: undefined } },
  });
  assert.equal(pruned.toString(), '---\ntitle: Doc\n---\nBody\n');

  // Resetting all registered leaves when opaque sibling exists inside seo: KEEPS seo:
  const withOpaqueBlock = parse('title: Doc\nseo:\n  title: Custom\n  customSeoKey: keep-me');
  const keptOpaqueBlock = serializeDocument(withOpaqueBlock, {
    metadata: { seo: { title: undefined } },
  });
  assert.equal(
    keptOpaqueBlock.toString(),
    '---\ntitle: Doc\nseo:\n  customSeoKey: keep-me\n---\nBody\n',
  );

  // Flow YAML opaque sibling inside seo:
  const withOpaqueFlow = parse('{title: A, seo: {title: B, custom: 1}}');
  const keptOpaqueFlow = serializeDocument(withOpaqueFlow, {
    metadata: { seo: { title: undefined } },
  });
  assert.equal(keptOpaqueFlow.toString(), '---\n{title: A, seo: {custom: 1}}\n---\nBody\n');

  // Resetting last leaf when comment exists on/inside seo: preserves comment and reparses cleanly
  const withComment = parse("title: 'Title # not comment' # real comment\nseo: # keep seo note\n  title: 'Old # hash' # leaf note");
  const afterCommentReset = serializeDocument(withComment, {
    metadata: { seo: { title: undefined } },
  });
  assert.match(afterCommentReset.toString(), /# real comment/);
  assert.match(afterCommentReset.toString(), /# keep seo note/);
  assert.match(afterCommentReset.toString(), /# leaf note/);
  assert.match(afterCommentReset.toString(), /title: 'Title # not comment'/);
  const reparsed = parseDocument(afterCommentReset, { path: 'docs/pages/a.md' });
  assert.equal(reparsed.metadata.title, 'Title # not comment');
  assert.equal(reparsed.authored.seo, undefined);

  // Regression: untouched empty `seo: {}` on a no-op save MUST return the exact original Buffer
  const emptySeoDoc = parse('title: Doc\nseo: {}');
  const noopEmptySeo = serializeDocument(emptySeoDoc);
  assert.strictEqual(noopEmptySeo, emptySeoDoc.buffer);
});

test('unknown YAML (top-level and nested), nested comments, quoting, BOM, and CRLF survive edits byte-for-byte', () => {
  const source = [
    '\uFEFF---',
    '# file comment',
    'owner: docs-team # top-level unknown',
    "title: 'Before'",
    'seo: # seo section',
    '  # nested comment',
    '  customTag: keep-me # nested unknown',
    '  title: "Old SEO Title" # title note',
    '---',
    'Body paragraph.',
    '',
  ].join('\r\n');

  const doc = parseDocument(Buffer.from(source), { path: 'docs/guides/install.md' });
  const updated = serializeDocument(doc, {
    metadata: {
      seo: { title: 'New SEO Title', noindex: false },
      featuredImage: './assets/hero.png',
      feed: false,
    },
  });

  const text = updated.toString();
  assert.ok(text.startsWith('\uFEFF---\r\n'));
  assert.ok(!text.replaceAll('\r\n', '').includes('\n'), 'all line endings must remain CRLF');
  assert.ok(text.includes('# file comment\r\n'));
  assert.ok(text.includes('owner: docs-team # top-level unknown\r\n'));
  assert.ok(text.includes("title: 'Before'\r\n"));
  assert.ok(text.includes('seo: # seo section\r\n'));
  assert.ok(text.includes('  # nested comment\r\n'));
  assert.ok(text.includes('  customTag: keep-me # nested unknown\r\n'));
  assert.ok(text.includes('  title: "New SEO Title" # title note\r\n'));
  assert.ok(text.includes('  noindex: false\r\n'));
  assert.ok(text.includes('featuredImage: ./assets/hero.png\r\n'));
  assert.ok(text.includes('feed: false\r\n'));
  assert.ok(text.endsWith('---\r\nBody paragraph.\r\n'));
});

test('YAML sequence (aliases) patches surgically and stays distinct from forbidden YAML *alias/&anchor/!!tag syntax', () => {
  // Add aliases to doc without it
  const noAliases = parse('title: Doc');
  const added = serializeDocument(noAliases, { metadata: { aliases: ['/old-one/', '/old-two/'] } });
  assert.equal(added.toString(), '---\ntitle: Doc\naliases:\n  - /old-one/\n  - /old-two/\n---\nBody\n');

  // Pure append leaves existing quoted lines & inline comments verbatim
  const withBlockAliases = parse(
    "title: Doc\naliases: # alias list\n  - '/first/' # first note\n  # gap comment\n  - \"/second/\"",
  );
  const appended = serializeDocument(withBlockAliases, {
    metadata: { aliases: ['/first/', '/second/', '/third/'] },
  });
  assert.ok(appended.toString().includes("  - '/first/' # first note\n  # gap comment\n  - \"/second/\"\n  - /third/\n"));

  // Pure subsequence deletion keeps untouched item & standalone comment
  const deleted = serializeDocument(withBlockAliases, {
    metadata: { aliases: ['/first/'] },
  });
  assert.ok(deleted.toString().includes("  - '/first/' # first note\n  # gap comment\n"));
  assert.ok(!deleted.toString().includes('"/second/"'));

  // Reorder/replace preserves matched quoting & comments
  const reordered = serializeDocument(withBlockAliases, {
    metadata: { aliases: ['/second/', '/new-one/'] },
  });
  assert.ok(reordered.toString().includes('  - "/second/"\n  - /new-one/\n'));
  assert.ok(reordered.toString().includes('# gap comment'));
  assert.ok(reordered.toString().includes('# first note'));

  // Clear to explicit [] preserves comments
  const cleared = serializeDocument(withBlockAliases, { metadata: { aliases: [] } });
  assert.match(cleared.toString(), /aliases: \[\] # alias list/);
  assert.ok(cleared.toString().includes('# gap comment'));
  assert.ok(cleared.toString().includes('# first note'));

  // Remove aliases key completely via undefined
  const removed = serializeDocument(withBlockAliases, { metadata: { aliases: undefined } });
  assert.doesNotMatch(removed.toString(), /^aliases:/m);
  assert.ok(removed.toString().includes('# alias list'));

  // Flow sequence update preserves quoting & comments
  const flowAliases = parse("title: Doc\naliases: ['/old/', '/older/']");
  const flowUpdated = serializeDocument(flowAliases, { metadata: { aliases: ['/older/', '/fresh/'] } });
  assert.equal(flowUpdated.toString(), "---\ntitle: Doc\naliases: ['/older/', /fresh/]\n---\nBody\n");

  // Forbidden YAML alias/anchor/tag syntax rejected even inside aliases:
  for (const forbidden of [
    'title: Doc\nanchor: &a /old/\naliases:\n  - *a',
    'title: Doc\naliases:\n  - !!str /old/',
    'title: Doc\naliases:\n  - &item /old/',
  ]) {
    assert.throws(
      () => parse(forbidden),
      /tags, anchors and aliases/,
      `Expected YAML anchor/alias/tag rejection for:\n${forbidden}`,
    );
  }
});

test('exact Buffer no-op and fail-closed verification on invalid updates', () => {
  const richBuf = Buffer.from(
    "\uFEFF---\r\n# keep\r\nextra: {a: 1}\r\ntitle: 'Hi'\r\nseo:\r\n  noindex: false\r\n  unknown: 2\r\naliases:\r\n  - /guides/setup\r\n---\r\nBody\r\n",
  );
  const doc = parseDocument(richBuf, { path: 'docs/guides/a.md' });
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.strictEqual(
    serializeDocument(doc, {
      metadata: { order: 0, status: 'publish', aliases: ['/guides/setup/'] },
    }),
    doc.buffer,
  );

  // Fail-closed invalid metadata updates
  for (const badMeta of [
    { seo: { description: '<script>x</script>' } },
    { aliases: ['https://evil.example/'] },
    { seo: { noindex: 'yes' } },
    { seo: null },
    { feed: 'true' },
  ]) {
    assert.throws(() => serializeDocument(doc, { metadata: badMeta }), SyntaxError);
  }

  // Numeric DB ref on synced pattern rejected
  assert.throws(
    () => serializeDocument(doc, { postContent: '<!-- wp:block {"ref":42} /-->' }),
    /Synced pattern "ref" must be a relative \.md file path, not a numeric database ID/,
  );
});

test('footnotes built-in field validates JSON shape, preserves raw formatting/extras/comments, and handles empty/clear/omit semantics', () => {
  const field = DEFAULT_METADATA_REGISTRY.get('footnotes');
  assert.ok(field);
  assert.equal(field.type, 'string');
  assert.deepEqual(field.scopes, ['entry']);
  assert.deepEqual(field.binding, { kind: 'native', key: 'footnotes' });
  assert.equal(field.defaultValue, undefined);
  assert.equal(field.panel, undefined);

  const schemaEntry = exportBootstrapMetadataSchema().find((f) => f.path === 'footnotes');
  assert.deepEqual(schemaEntry, {
    path: 'footnotes',
    type: 'string',
    scopes: ['entry'],
    binding: { kind: 'native', key: 'footnotes' },
  });
  assert.deepEqual(
    selectOverrides({ title: 'Doc', footnotes: '[{"id":"a","content":"Note"}]' }),
    {},
  );

  // Absent footnotes + incoming empty array ('[]' or '[ ]') does NOT write footnotes
  const cleanDoc = parse('title: Clean');
  assert.strictEqual(serializeDocument(cleanDoc, { metadata: { footnotes: '[]' } }), cleanDoc.buffer);
  assert.strictEqual(serializeDocument(cleanDoc, { metadata: { footnotes: ' [ ] ' } }), cleanDoc.buffer);

  // Adding footnotes writes YAML string scalar and round-trips
  const fnJson = '[{"id":"fn-1","content":"<em>Café</em> — note"}]';
  const added = serializeDocument(cleanDoc, { metadata: { footnotes: fnJson } });
  const reparsedAdded = parseDocument(added, { path: 'docs/pages/a.md' });
  assert.equal(reparsedAdded.metadata.footnotes, fnJson);
  assert.equal(reparsedAdded.authored.footnotes, fnJson);

  // Already-authored '[]' retained verbatim on no-op or identical incoming
  const authoredEmpty = parse("title: Empty\nfootnotes: '[ ]'");
  assert.strictEqual(serializeDocument(authoredEmpty, { metadata: { footnotes: '[]' } }), authoredEmpty.buffer);

  // Semantically identical JSON preserves original authored string formatting, extra keys, Unicode, unknown YAML, and comments
  const richSource = [
    '---',
    '# Top comment',
    'owner: docs-team # keep unknown',
    'title: Rich Footnotes',
    'footnotes: \'[ { "content": "<em>Café</em>", "id": "a", "extra": 42 }, { "id": "b", "content": "" } ]\' # fn note',
    '---',
    '<!-- wp:footnotes /-->',
    '',
  ].join('\n');
  const richDoc = parseDocument(Buffer.from(richSource), { path: 'docs/pages/rich.md' });
  const reorderedIncoming = JSON.stringify([
    { id: 'a', content: '<em>Café</em>', extra: 42 },
    { id: 'b', content: '' },
  ]);
  assert.strictEqual(
    serializeDocument(richDoc, { metadata: { footnotes: reorderedIncoming } }),
    richDoc.buffer,
  );
  // Omitted footnotes leaves existing value untouched
  assert.strictEqual(serializeDocument(richDoc, { metadata: { title: 'Rich Footnotes' } }), richDoc.buffer);

  // Changing footnotes keeps single-quote style, unknown YAML, and comments
  const updatedJson = '[{"id":"a","content":"Updated \\"quoted\\" & café"}]';
  const updated = serializeDocument(richDoc, { metadata: { footnotes: updatedJson } });
  assert.ok(updated.toString().includes('# Top comment'));
  assert.ok(updated.toString().includes('owner: docs-team # keep unknown'));
  assert.ok(updated.toString().includes('# fn note'));
  assert.equal(parseDocument(updated, { path: 'docs/pages/rich.md' }).metadata.footnotes, updatedJson);

  // Explicit clearing to '[]' writes '[]'; undefined removes key completely (preserving comment)
  const cleared = serializeDocument(richDoc, { metadata: { footnotes: '[]' } });
  assert.equal(parseDocument(cleared, { path: 'docs/pages/rich.md' }).authored.footnotes, '[]');
  const removed = serializeDocument(richDoc, { metadata: { footnotes: undefined } });
  assert.equal(Object.hasOwn(parseDocument(removed, { path: 'docs/pages/rich.md' }).authored, 'footnotes'), false);
  assert.ok(removed.toString().includes('# fn note'));

  // Never infer footnotes from core/footnotes block markup alone
  const blockOnly = parseDocument(
    Buffer.from('---\ntitle: Block Only\n---\n\n<!-- wp:footnotes /-->\n'),
    { path: 'docs/pages/block-only.md' },
  );
  assert.equal(Object.hasOwn(blockOnly.metadata, 'footnotes'), false);
  assert.equal(Object.hasOwn(blockOnly.authored, 'footnotes'), false);

  // Invalid footnotes shapes rejected both on parse and on serializeDocument patch
  const invalidValues = [
    ['not-json', /malformed JSON/i],
    ['{}', /JSON array/i],
    ['["str"]', /footnotes\[0\].*object/i],
    ['[{"id":"","content":"x"}]', /footnotes\[0\]\.id/i],
    ['[{"id":"   ","content":"x"}]', /footnotes\[0\]\.id/i],
    ['[{"id":"a","content":"1"},{"id":"a","content":"2"}]', /footnotes\[1\]\.id.*duplicate/i],
    ['[{"id":"a","content":123}]', /footnotes\[0\]\.content/i],
    ['[{"id":"a"}]', /footnotes\[0\]\.content/i],
  ];
  for (const [badJson, pattern] of invalidValues) {
    assert.throws(
      () => parse(`title: Bad\nfootnotes: ${JSON.stringify(badJson)}`),
      (err) => err instanceof SyntaxError && pattern.test(err.message),
      `Expected parse rejection for ${badJson}`,
    );
    assert.throws(
      () => serializeDocument(richDoc, { metadata: { footnotes: badJson } }),
      (err) => err instanceof SyntaxError && pattern.test(err.message),
      `Expected serialize rejection for ${badJson}`,
    );
  }
  assert.throws(() => parse('title: Bad\nfootnotes:\n  - id: a'), SyntaxError);
  assert.throws(() => parse('title: Bad\nfootnotes: null'), SyntaxError);
});

test('GD-79: navTitle parses, round-trips byte-preservingly, rejects invalid values, and rejects non-public patterns', async () => {
  const field = DEFAULT_METADATA_REGISTRY.get('navTitle');
  assert.deepEqual(
    { path: field?.path, type: field?.type, scopes: field?.scopes, binding: field?.binding, panel: field?.panel },
    {
      path: 'navTitle',
      type: 'string',
      scopes: ['entry'],
      binding: { kind: 'override', key: 'navTitle' },
      panel: { group: 'navigation', control: 'text', label: 'Navigation title' },
    },
  );
  assert.deepEqual(selectOverrides({ title: 'Long Page Title', navTitle: 'Short' }), { navTitle: 'Short' });

  // Byte-preserving add, edit, and remove (preserving BOM, CRLF, comments, unknown keys, quoting, and body bytes)
  const source = [
    '\uFEFF---',
    '# Top note',
    'owner: docs-team # untouched',
    "title: 'Gutendocs documentation'",
    '---',
    '',
    'Body **untouched**.',
    '',
  ].join('\r\n');
  const baseDoc = parseDocument(Buffer.from(source), { path: 'docs/pages/index.md' });
  assert.equal(Object.hasOwn(baseDoc.metadata, 'navTitle'), false);
  assert.strictEqual(serializeDocument(baseDoc), baseDoc.buffer);

  const addedBuf = serializeDocument(baseDoc, { metadata: { navTitle: 'Home' } });
  const addedText = addedBuf.toString();
  assert.ok(addedText.startsWith('\uFEFF---\r\n# Top note\r\nowner: docs-team # untouched\r\ntitle: \'Gutendocs documentation\'\r\n'));
  assert.ok(addedText.includes('navTitle: Home\r\n---\r\n\r\nBody **untouched**.\r\n'));
  assert.ok(!addedText.replaceAll('\r\n', '').includes('\n'));

  const addedDoc = parseDocument(addedBuf, { path: 'docs/pages/index.md' });
  assert.equal(addedDoc.metadata.navTitle, 'Home');
  assert.equal(addedDoc.authored.navTitle, 'Home');
  assert.equal(Object.hasOwn(addedDoc.customMeta, 'navTitle'), false);
  assert.strictEqual(serializeDocument(addedDoc), addedDoc.buffer);

  const editedBuf = serializeDocument(addedDoc, { metadata: { navTitle: 'Start Here' } });
  assert.equal(editedBuf.toString(), addedText.replace('navTitle: Home', 'navTitle: Start Here'));

  const editedDoc = parseDocument(editedBuf, { path: 'docs/pages/index.md' });
  const removedBuf = serializeDocument(editedDoc, { metadata: { navTitle: undefined } });
  assert.equal(removedBuf.toString(), source);

  // Invalid navTitle values rejected on parse (throw + collectDiagnostics) and on serializeDocument
  const invalidYamlCases = [
    'title: Doc\nnavTitle: ""',
    'title: Doc\nnavTitle: "   "',
    'title: Doc\nnavTitle: null',
    'title: Doc\nnavTitle: 123',
    'title: Doc\nnavTitle: true',
    'title: Doc\nnavTitle:\n  - Home',
    'title: Doc\nnavTitle: "Line 1\\nLine 2"',
    'title: Doc\nnavTitle: "Bad\\u0007Char"',
    'title: Doc\nnavTitle: "<b>Home</b>"',
    'title: Doc\nnavTitle: "<script>alert(1)</script>"',
  ];
  for (const yaml of invalidYamlCases) {
    assert.throws(
      () => parse(yaml),
      (err) => err instanceof SyntaxError && err.code === 'metadata-invalid' && err.diagnostics?.[0]?.key === 'navTitle',
      `Expected navTitle parse rejection for:\n${yaml}`,
    );
    const collected = parseDocument(Buffer.from(`---\n${yaml}\n---\nBody\n`), {
      path: 'docs/pages/a.md',
      collectDiagnostics: true,
    });
    assert.ok(
      collected.diagnostics.some((d) => d.code === 'metadata-invalid' && d.key === 'navTitle'),
      `Expected metadata-invalid diagnostic for:\n${yaml}`,
    );
  }
  for (const badVal of ['', '   ', null, 42, true, ['Home'], 'Line 1\nLine 2', 'Bad\u0007Char', '<b>Home</b>']) {
    assert.throws(
      () => serializeDocument(baseDoc, { metadata: { navTitle: badVal } }),
      SyntaxError,
      `Expected serializeDocument rejection for navTitle=${JSON.stringify(badVal)}`,
    );
  }

  // Non-public documents (docs/patterns/*.md) reject navTitle cleanly
  const patSrc = Buffer.from('---\ntitle: CTA\nnavTitle: Short CTA\n---\n\nBody.\n');
  assert.throws(
    () => parseDocument(patSrc, { path: 'docs/patterns/cta.md', isPublic: false }),
    (err) =>
      err instanceof SyntaxError &&
      err.code === 'metadata-invalid' &&
      err.diagnostics?.[0]?.key === 'navTitle' &&
      /Non-public documents do not support "navTitle"/i.test(err.message),
  );
  const patCollected = parseDocument(patSrc, {
    path: 'docs/patterns/cta.md',
    isPublic: false,
    collectDiagnostics: true,
  });
  assert.equal(patCollected.diagnostics.length, 1);
  assert.equal(patCollected.diagnostics[0].code, 'metadata-invalid');
  assert.equal(patCollected.diagnostics[0].key, 'navTitle');
  assert.equal(Object.hasOwn(patCollected.metadata, 'navTitle'), false);

  // Project-level check rejects navTitle on docs/patterns/*.md
  const { runProjectCheck } = await import('../../src/content/check.js');
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'patterns'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\nnavTitle: Start\n---\n\nHi.\n');
    writeFileSync(path.join(dir, 'docs', 'patterns', 'cta.md'), '---\ntitle: CTA\nnavTitle: Bad\n---\n\nHi.\n');
    const cfg = validateConfig({ version: 1, siteTitle: 'Docs' }, { projectRoot: dir });
    const res = await runProjectCheck({ config: cfg });
    assert.equal(res.ok, false);
    assert.ok(
      res.diagnostics.some(
        (d) =>
          d.code === 'metadata-invalid' &&
          (d.key === 'navTitle' || d.target === 'navTitle') &&
          d.file === 'docs/patterns/cta.md' &&
          d.line === 3 &&
          /Non-public documents do not support "navTitle"/i.test(d.message),
      ),
    );
  });
});
