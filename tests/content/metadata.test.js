import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_METADATA_REGISTRY,
  DEFAULT_TITLE_PATTERN,
  deriveFilenameTitle,
  documentIdentity,
  formatTitlePattern,
  normalizeSlug,
  normalizeStem,
  parseDocument,
  parseFrontmatterDateToMysqlGmt,
  patchMetadata,
  RESERVED_FRONTMATTER_KEYS,
  serializeDocument,
  validateFrontmatterDate,
  validateTree,
} from '../../src/content/index.js';

const path = 'docs/pages/a.md';
function parse(yaml, file = path) {
  return parseDocument(Buffer.from('---\n' + yaml + '\n---\nBody'), { path: file });
}

test('partial metadata edits touch exactly one scalar and preserve unknown fields', () => {
  const source =
    "\uFEFF---\r\nextra: [x, y] # untouched\r\norder: -4\r\ntitle: 'Before' # title\r\n---\r\n😄\r\n";
  const doc = parseDocument(Buffer.from(source));
  assert.deepEqual(doc.metadata, { title: 'Before', order: -4, status: 'publish' });
  const { start, end } = doc.spans.metadata.title;
  assert.equal(doc.buffer.subarray(start, end).toString(), "'Before'");
  const edited = serializeDocument(doc, { metadata: { title: "It's done" } });
  assert.deepEqual(edited, Buffer.from(source.replace('Before', "It''s done")));
  assert.equal(
    serializeDocument(doc, { metadata: { status: 'draft' } }).toString(),
    source.replace('---\r\n😄', 'status: draft\r\n---\r\n😄'),
  );
});

test('omitted defaults, quoted strings, flow YAML and explicit scalar changes', () => {
  const doc = parse('title: A\nstatus: draft');
  assert.deepEqual(doc.metadata, { title: 'A', status: 'draft', order: 0 });
  const changed = serializeDocument(doc, { metadata: { title: 'true', order: 3, status: 'private' } });
  assert.equal(changed.toString(), '---\ntitle: "true"\nstatus: private\norder: 3\n---\nBody');
  assert.equal(
    serializeDocument(parse('{title: Hi}'), { metadata: { order: 5 } }).toString(),
    '---\n{title: Hi, order: 5}\n---\nBody',
  );
});

test('removed parent frontmatter is rejected with file, line, and metadata-invalid diagnostic', () => {
  for (const yaml of ['title: Hi\nparent: guide', 'title: Hi\nparent: null', 'title: Hi\nparent:']) {
    assert.throws(
      () => parse(yaml),
      (e) =>
        e.path === path &&
        e.line === 3 &&
        e.code === 'metadata-invalid' &&
        e.diagnostics?.[0]?.key === 'parent' &&
        /parent.*removed/i.test(e.message),
      `Expected parent rejection for ${JSON.stringify(yaml)}`,
    );

    const collected = parseDocument(Buffer.from(`---\n${yaml}\n---\nBody`), {
      path,
      collectDiagnostics: true,
    });
    assert.equal(collected.diagnostics.length, 1);
    assert.equal(collected.diagnostics[0].code, 'metadata-invalid');
    assert.equal(collected.diagnostics[0].key, 'parent');
    assert.equal(collected.diagnostics[0].file, path);
    assert.equal(collected.diagnostics[0].line, 3);
  }
});

test('invalid YAML and invalid values report file, line and reason', () => {
  for (const [yaml, line, issue] of [
    ['title: " "', 2, /title/],
    ['title: 3', 2, /title/],
    ['title: Hi\ntitle: Bye', 3, /unique/],
    ['title: Hi\nstatus: archived', 3, /status/],
    ['title: Hi\nextra: !!str hello', 3, /tags/],
    ['title: Hi\nextra: &a hey\ncopy: *a', 3, /aliases/],
    ['title: Hi\nparent: ../a', 3, /removed/i],
    ['title: Hi\norder: 2.2', 3, /integer/],
    ['title: Hi\norder: 9007199254740992', 3, /integer/],
    ['title: broken: text', 2, /mapping/i],
  ]) {
    assert.throws(
      () => parse(yaml),
      (e) => e.path === path && e.line === line && issue.test(e.message),
    );
  }
  for (const status of ['publish', 'draft', 'private', 'pending', 'future']) {
    assert.equal(parse(`title: Hi\nstatus: ${status}`).metadata.status, status);
  }
  for (const text of ['---\ntitle: Hi', Buffer.from([255])]) {
    assert.throws(() => parseDocument(Buffer.from(text), { path }), /docs\/pages\/a.md:1:/);
  }
});

test('home, type roots, configured paths, custom permalinks and portable segments', () => {
  const route = (stem) => documentIdentity('docs/' + stem + '.md').route;
  assert.equal(route('pages/index'), '/');
  assert.equal(route('pages/guide/index'), '/guide/');
  assert.equal(route('posts/news'), '/posts/news/');
  assert.deepEqual(
    documentIdentity('manual/guides/start.md', {
      docsRoot: 'manual',
      postTypes: { guides: { type: 'guide' } },
    }),
    {
      path: 'manual/guides/start.md',
      folder: 'guides',
      type: 'guide',
      hierarchical: false,
      stem: 'start',
      route: '/guides/start/',
    },
  );
  assert.equal(
    documentIdentity('docs/posts/release.md', {
      postTypes: { posts: { permalink: '/blog/%year%/%month%/%postname%/' } },
      date: '2026-05-09',
    }).route,
    '/blog/2026/05/release/',
  );
  assert.throws(
    () =>
      documentIdentity('docs/posts/release.md', {
        postTypes: { posts: { permalink: '/blog/%year%/%postname%/' } },
      }),
    /date/i,
  );
  assert.equal(route('pages/Mixed'), '/mixed/');
  for (const bad of ['pages/assets/a', 'pages/Assets/a', 'pages/pagefind', 'pages/Bad_Name', 'pages/../a', 'missing/a']) {
    assert.throws(() => route(bad), /docs\//);
  }
  assert.equal(normalizeSlug('abc-1'), 'abc-1');
  assert.throws(() => normalizeStem('a//b'), /slug/);
});

test('folder-based hierarchy derives parents strictly from folder layout and rejects route collisions', () => {
  const page = (stem) => parse('title: A', 'docs/pages/' + stem + '.md');
  const tree = validateTree([
    page('index'),
    page('top'),
    page('a/index'),
    page('a/child'),
    page('a/b/c'),
    page('alt'),
    page('alt/leaf'),
    parse('title: Nested Post', 'docs/posts/2026/news.md'),
  ]);
  assert.deepEqual(
    tree.map((item) => [item.folder + '/' + item.stem, item.parent]),
    [
      ['pages/index', null],
      ['pages/top', null],
      ['pages/a/index', null],
      ['pages/a/child', 'a/index'],
      ['pages/a/b/c', 'a/b/index'],
      ['pages/alt', null],
      ['pages/alt/leaf', 'alt'],
      ['posts/2026/news', null],
    ],
  );
  assert.throws(() => validateTree([page('a'), page('a/index')]), /a\/index.md:1: Duplicate route.*a.md/);
  assert.throws(
    () => validateTree([page('posts/x'), parse('title: X', 'docs/posts/x.md')]),
    /Duplicate route/,
  );
});

test('formatTitlePattern expands repeating parent groups, site tokens, dates, and escaped parens', () => {
  const pat = '%title% (| %parent%) | %site-title%';
  assert.equal(formatTitlePattern(pat, { title: 'Home', parents: [], siteTitle: 'Acme' }), 'Home | Acme');
  assert.equal(formatTitlePattern(pat, { title: 'Install', parents: ['Guides'], siteTitle: 'Acme' }), 'Install | Guides | Acme');
  assert.equal(
    formatTitlePattern(pat, { title: 'Linux', parents: ['Install', 'Guides'], siteTitle: 'Acme' }),
    'Linux | Install | Guides | Acme',
  );
  assert.equal(
    formatTitlePattern('%title% \\(beta\\) (- %parent%) | %site-tagline%', {
      title: 'CLI',
      parents: ['Tools', 'Reference'],
      siteTagline: 'Fast docs',
    }),
    'CLI (beta) - Tools - Reference | Fast docs',
  );
  assert.equal(
    formatTitlePattern('%title% (%date% %year%/%month%/%monthnum%/%day% %hour%:%minute%:%second%)', {
      title: 'Release',
      date: '2026-05-09T14:07:03Z',
    }),
    'Release (2026-05-09 2026/05/05/09 14:07:03)',
  );
  assert.equal(
    formatTitlePattern('%title% - %parent% | %site-title%', { title: 'Leaf', parents: ['Section'], siteTitle: 'Acme' }),
    'Leaf - Section | Acme',
  );
  // Default pattern applies when pattern is omitted; empty page title resolves %title% to "" without falling back to siteTitle
  assert.equal(DEFAULT_TITLE_PATTERN, '%title% | %site-title%');
  assert.equal(formatTitlePattern(null, { title: 'Home', siteTitle: 'Acme' }), 'Home | Acme');
  assert.equal(formatTitlePattern(DEFAULT_TITLE_PATTERN, { title: '', siteTitle: 'Acme' }), '| Acme');
  assert.equal(formatTitlePattern('%title%', { title: '', siteTitle: 'Acme' }), '');
});

test('comments survive edits to block scalars and sibling fields', () => {
  const doc = parse('title: | # heading\n  Old\nstatus: draft # state');
  const result = serializeDocument(doc, { metadata: { title: 'New', status: 'private' } });
  assert.equal(result.toString(), '---\ntitle: New # heading\nstatus: private # state\n---\nBody');
});

test('Workflow 3: absent frontmatter derives H1 or filename title, excludes inferred H1 from postContent, and synthesizes minimal YAML only when needed', () => {
  // 1. ATX H1 without frontmatter
  const atxSrc = '# Getting Started\n\nFirst paragraph.\n';
  const atxDoc = parseDocument(Buffer.from(atxSrc), { path: 'docs/pages/intro.md' });
  assert.equal(atxDoc.header.hasFrontmatter, false);
  assert.equal(atxDoc.titleOrigin, 'h1');
  assert.deepEqual(atxDoc.titleRange, { start: 0, end: '# Getting Started'.length });
  assert.equal(atxDoc.metadata.title, 'Getting Started');
  assert.deepEqual(atxDoc.authored, {});
  assert.doesNotMatch(atxDoc.postContent, /<h1/);
  assert.match(atxDoc.postContent, /First paragraph\./);
  assert.strictEqual(serializeDocument(atxDoc), atxDoc.buffer);

  // Body edit adds NO frontmatter and preserves H1 verbatim
  const bodyEdited = serializeDocument(atxDoc, {
    postContent: atxDoc.postContent.replace('First', 'Updated'),
  });
  assert.equal(bodyEdited.toString(), '# Getting Started\n\nUpdated paragraph.\n');

  // H1 title rename patches heading in-place without adding frontmatter
  const h1Renamed = serializeDocument(atxDoc, { metadata: { title: 'Quick Start' } });
  assert.equal(h1Renamed.toString(), '# Quick Start\n\nFirst paragraph.\n');

  // Changing status to draft synthesizes minimal YAML block without adding title
  const drafted = serializeDocument(atxDoc, { metadata: { status: 'draft' } });
  assert.equal(drafted.toString(), '---\nstatus: draft\n---\n\n# Getting Started\n\nFirst paragraph.\n');

  // 2. Setext H1 with CRLF
  const setextSrc = 'Guide Title\r\n===========\r\n\r\nBody line.\r\n';
  const setextDoc = parseDocument(Buffer.from(setextSrc), { path: 'docs/pages/guide.md' });
  assert.equal(setextDoc.titleOrigin, 'h1');
  assert.equal(setextDoc.metadata.title, 'Guide Title');
  const setextRenamed = serializeDocument(setextDoc, { metadata: { title: 'New Guide' } });
  assert.equal(setextRenamed.toString(), 'New Guide\r\n===========\r\n\r\nBody line.\r\n');
  const setextDraft = serializeDocument(setextDoc, { metadata: { status: 'draft' } });
  assert.equal(setextDraft.toString(), '---\r\nstatus: draft\r\n---\r\n\r\nGuide Title\r\n===========\r\n\r\nBody line.\r\n');

  // 3. Filename-derived titles (getting-started.md, pages/index.md, pages/guide/index.md)
  const fnDoc = parseDocument(Buffer.from('Plain body.\n'), { path: 'docs/pages/getting-started.md' });
  assert.equal(fnDoc.titleOrigin, 'filename');
  assert.equal(fnDoc.titleRange, null);
  assert.equal(fnDoc.metadata.title, 'Getting Started');
  assert.equal(parseDocument(Buffer.from('Home body.\n'), { path: 'docs/pages/index.md' }).metadata.title, 'Home');
  assert.equal(parseDocument(Buffer.from('Guide body.\n'), { path: 'docs/pages/guide/index.md' }).metadata.title, 'Guide');

  // Unchanged filename title + body edit adds NO frontmatter
  assert.equal(
    serializeDocument(fnDoc, {
      metadata: { title: 'Getting Started' },
      postContent: fnDoc.postContent.replace('Plain', 'Edited'),
    }).toString(),
    'Edited body.\n',
  );

  // Changed filename title writes explicit title in minimal frontmatter
  assert.equal(
    serializeDocument(fnDoc, { metadata: { title: 'Custom Title' } }).toString(),
    '---\ntitle: Custom Title\n---\n\nPlain body.\n',
  );
});

test('Workflow 3: foreign-only YAML frontmatter preserves comments, quoting, flow maps, and CRLF across body edits and status changes', () => {
  const foreignSrc = [
    '---',
    '# Foreign metadata comment',
    "author: 'Steffi'",
    'meta: {team: docs, rev: 2}',
    '---',
    '',
    '# Foreign Heading',
    '',
    'Original body.',
    '',
  ].join('\r\n');

  const doc = parseDocument(Buffer.from(foreignSrc), { path: 'docs/pages/foreign.md' });
  assert.equal(doc.header.hasFrontmatter, true);
  assert.equal(doc.titleOrigin, 'h1');
  assert.equal(doc.metadata.title, 'Foreign Heading');
  assert.deepEqual(doc.authored, {});
  assert.strictEqual(serializeDocument(doc), doc.buffer);

  // Body edit followed by status: draft preserves all foreign YAML verbatim
  const afterBody = serializeDocument(doc, {
    postContent: doc.postContent.replace('Original', 'Revised'),
  });
  assert.equal(afterBody.toString(), foreignSrc.replace('Original', 'Revised'));

  const doc2 = parseDocument(afterBody, { path: 'docs/pages/foreign.md' });
  const afterDraft = serializeDocument(doc2, { metadata: { status: 'draft' } });
  assert.equal(
    afterDraft.toString(),
    foreignSrc.replace('Original', 'Revised').replace('---\r\n\r\n# Foreign Heading', 'status: draft\r\n---\r\n\r\n# Foreign Heading'),
  );
});

test('intentional empty seo.description suppresses inherited defaults while empty seo.title is rejected', async () => {
  const { validateConfig, resolveEntryMetadata } = await import('../../src/config/index.js');
  const { applyDocumentHead } = await import('../../src/build/head.js');
  const { planDiscovery } = await import('../../src/build/discovery.js');
  const parse5 = await import('parse5');

  const src = [
    '---',
    'title: Plain Override',
    'seo:',
    '  description: ""',
    '---',
    '',
    'Body text.',
    '',
  ].join('\n');

  const doc = parseDocument(Buffer.from(src), { path: 'docs/pages/override.md' });
  assert.equal(doc.authored.seo.description, '');
  assert.strictEqual(serializeDocument(doc), doc.buffer);

  // Patching seo.description from a non-empty value to intentional "" writes quoted "" and round-trips cleanly
  const nonEmptyDoc = parseDocument(
    Buffer.from('---\ntitle: Plain Override\nseo:\n  description: Custom\n---\n\nBody.\n'),
    { path: 'docs/pages/override.md' },
  );
  const clearedBuf = serializeDocument(nonEmptyDoc, {
    metadata: { seo: { description: '' } },
  });
  const reparsed = parseDocument(clearedBuf, { path: 'docs/pages/override.md' });
  assert.equal(reparsed.authored.seo.description, '');

  // Empty or whitespace-only seo.title and whitespace-only seo.description are rejected cleanly
  for (const badYaml of [
    '---\ntitle: Bad\nseo:\n  title: ""\n---\n\nBody.\n',
    '---\ntitle: Bad\nseo:\n  title: "   "\n---\n\nBody.\n',
    '---\ntitle: Bad\nseo:\n  description: "   "\n---\n\nBody.\n',
  ]) {
    assert.throws(
      () => parseDocument(Buffer.from(badYaml), { path: 'docs/pages/bad.md' }),
      /nonblank/i,
    );
  }
  assert.throws(
    () => serializeDocument(nonEmptyDoc, { metadata: { seo: { title: '' } } }),
    /nonblank/i,
  );

  const cfg = validateConfig(
    {
      version: 1,
      siteTitle: 'Docs Site',
      siteUrl: 'https://example.org/',
      defaults: {
        feed: true,
        seo: {
          description: 'Default site description',
        },
      },
    },
    { projectRoot: '/tmp/gd50-empty-override' },
  );

  const resolved = resolveEntryMetadata(cfg, 'pages', doc.authored, {
    entryPath: 'pages/override.md',
    title: doc.metadata.title,
  });
  assert.equal(resolved.effective.seo.title, 'Plain Override | Docs Site');
  assert.equal(resolved.provenance['seo.title'], 'builtin');
  assert.equal(resolved.effective.seo.description, '');
  assert.equal(resolved.provenance['seo.description'], 'entry');

  // Head emission suppresses inherited description and applies default %title% | %site-title% to <title>, og:title, twitter:title
  const ast = parse5.parse('<!doctype html><html><head><title>WP</title></head><body><main>Hi</main></body></html>');
  await applyDocumentHead(ast, {
    config: cfg,
    doc: { folder: 'pages', relPath: 'pages/override.md', route: '/override/', metadata: doc.metadata },
    resolved,
    outputRelPath: 'override/index.html',
  });
  const html = parse5.serialize(ast);
  assert.match(html, /<title>Plain Override \| Docs Site<\/title>/);
  assert.match(html, /property="og:title" content="Plain Override \| Docs Site"/);
  assert.match(html, /name="twitter:title" content="Plain Override \| Docs Site"/);
  assert.doesNotMatch(html, /Default site description/);
  assert.doesNotMatch(html, /name="description"/);
  assert.doesNotMatch(html, /property="og:description"/);

  // RSS feed omits <description> when suppressed with ""
  const plan = planDiscovery(cfg, [
    {
      key: 'pages/override',
      folder: 'pages',
      relPath: 'pages/override.md',
      route: '/override/',
      metadata: doc.metadata,
      resolved,
    },
  ]);
  const feedXml = plan.files.get('feed.xml');
  assert.ok(feedXml);
  const itemBlock = feedXml.match(/<item>[\s\S]*?<\/item>/)?.[0] ?? '';
  assert.ok(itemBlock.length > 0);
  assert.doesNotMatch(itemBlock, /Default site description/);
  assert.doesNotMatch(itemBlock, /<description>/);
});

test('date frontmatter field validates ISO-8601 dates/datetimes, converts to UTC MySQL datetime, and stays optional', () => {
  const field = DEFAULT_METADATA_REGISTRY.get('date');
  assert.ok(field);
  assert.equal(field.type, 'string');
  assert.deepEqual(field.scopes, ['entry']);
  assert.deepEqual(field.binding, { kind: 'native', key: 'date' });
  assert.equal(field.required, undefined);
  assert.equal(field.defaultValue, undefined);

  // Valid formats and UTC conversion
  const validCases = [
    ['2026-05-01', '2026-05-01 00:00:00'],
    ['2024-02-29', '2024-02-29 00:00:00'],
    ['2026-05-01T14:30:45', '2026-05-01 14:30:45'],
    ['2026-05-01T14:30:45Z', '2026-05-01 14:30:45'],
    ['2026-05-01T14:30:45.123Z', '2026-05-01 14:30:45'],
    ['2026-05-01T14:30:00+02:00', '2026-05-01 12:30:00'],
    ['2026-05-01T01:00:00+03:00', '2026-04-30 22:00:00'],
    ['2026-05-01T23:30:00-02:00', '2026-05-02 01:30:00'],
    ['2026-05-01 09:15:30', '2026-05-01 09:15:30'],
  ];
  for (const [input, expectedGmt] of validCases) {
    assert.equal(validateFrontmatterDate(input), input);
    assert.equal(parseFrontmatterDateToMysqlGmt(input), expectedGmt);
    const parsed = parse(`title: Dated\ndate: ${input.includes(':') ? JSON.stringify(input) : input}`);
    assert.equal(parsed.metadata.date, input);
    assert.equal(parsed.authored.date, input);
    assert.equal(Object.hasOwn(parsed.customMeta, 'date'), false);
  }

  // Unquoted ISO datetime in YAML parses as string and validates
  const unquoted = parse('title: Unquoted\ndate: 2026-05-01T10:20:30Z');
  assert.equal(unquoted.metadata.date, '2026-05-01T10:20:30Z');

  // Invalid dates throw SyntaxError and parseFrontmatterDateToMysqlGmt returns null
  const invalidCases = [
    '',
    'not-a-date',
    '2026-02-30',
    '2025-02-29',
    '2026-13-01',
    '2026-04-31',
    '2026-05-01T24:00:00Z',
    '2026-05-01T10:60:00Z',
    '2026-05-01T10:00:00+25:00',
    ' 2026-05-01 ',
    null,
    undefined,
    12345,
  ];
  for (const bad of invalidCases) {
    assert.equal(parseFrontmatterDateToMysqlGmt(bad), null, `expected null for ${String(bad)}`);
    assert.throws(() => validateFrontmatterDate(bad), SyntaxError);
  }
  assert.throws(() => parse('title: Bad\ndate: 2026-02-30'), SyntaxError);
  assert.throws(() => parse('title: Bad\ndate: not-a-date'), SyntaxError);

  // Optional: omitted date stays absent on parse and serialize; can be added, updated, and removed
  const undated = parse('title: Undated');
  assert.equal(Object.hasOwn(undated.metadata, 'date'), false);
  assert.strictEqual(serializeDocument(undated), undated.buffer);
  const withDate = serializeDocument(undated, { metadata: { date: '2026-05-01' } });
  assert.equal(withDate.toString(), '---\ntitle: Undated\ndate: 2026-05-01\n---\nBody');
  const docWithDate = parseDocument(withDate, { path });
  assert.strictEqual(serializeDocument(docWithDate, { metadata: { title: 'Undated' } }), docWithDate.buffer);
  const removedDate = serializeDocument(docWithDate, { metadata: { date: undefined } });
  assert.equal(removedDate.toString(), '---\ntitle: Undated\n---\nBody');
});

test('customMeta extracts arbitrary top-level YAML keys and patches add/update/delete byte-preservingly while keeping comments and untouched keys', () => {
  assert.deepEqual(
    [...RESERVED_FRONTMATTER_KEYS].sort(),
    ['aliases', 'date', 'featuredImage', 'feed', 'footnotes', 'navTitle', 'order', 'parent', 'seo', 'status', 'title'],
  );

  const source = [
    '\uFEFF---',
    '# Top comment',
    'title: Custom Meta Doc',
    'seo:',
    '  title: SEO Title',
    '  nested_opaque: keep-me # nested opaque comment',
    "author: 'Steffi' # keep author comment",
    'rating: 5 # keep rating comment',
    'tags: # keep tags comment',
    '  - docs # first tag',
    '  - wp',
    'meta: {team: docs, rev: 2} # keep flow comment',
    'obsolete: drop-me # keep obsolete comment',
    '---',
    '',
    'Body text.',
    '',
  ].join('\r\n');

  const doc = parseDocument(Buffer.from(source), { path });
  assert.deepEqual(doc.customMeta, {
    author: 'Steffi',
    rating: 5,
    tags: ['docs', 'wp'],
    meta: { team: 'docs', rev: 2 },
    obsolete: 'drop-me',
  });
  // JSON-safe (no BigInts leaked)
  assert.doesNotThrow(() => JSON.stringify(doc.customMeta));

  // Without customMeta option, all custom keys stay byte-for-byte identical
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  const titleOnly = serializeDocument(doc, { metadata: { title: 'Renamed' } });
  assert.equal(titleOnly.toString(), source.replace('title: Custom Meta Doc', 'title: Renamed'));

  // Passing identical customMeta is a strict Buffer no-op
  assert.strictEqual(
    serializeDocument(doc, { customMeta: structuredClone(doc.customMeta) }),
    doc.buffer,
  );

  // Add, update (scalar, array, nested object, flow map), delete, and ignore reserved/empty keys in one patch
  const patched = serializeDocument(doc, {
    customMeta: {
      title: 'Ignored reserved key',
      seo: { title: 'Ignored reserved container' },
      '': 'Ignored empty key',
      author: 'Steffi', // untouched -> single quotes and comment stay byte-for-byte
      rating: 4.5, // scalar update
      tags: ['docs', 'wordpress', 'static'], // block seq update
      meta: { team: 'core', rev: 3 }, // flow map update
      obsolete: undefined, // removed, comment survives
      added_flag: true,
      added_obj: { title: 'Nested reserved name ok', items: [1, 'two', null] },
    },
  });
  const text = patched.toString();

  // BOM, CRLF, untouched key, nested opaque key, and ALL comments survive
  assert.ok(text.startsWith('\uFEFF---\r\n'));
  assert.ok(text.includes('# Top comment\r\n'));
  assert.ok(text.includes('  nested_opaque: keep-me # nested opaque comment\r\n'));
  assert.ok(text.includes("author: 'Steffi' # keep author comment\r\n"));
  assert.ok(text.includes('rating: 4.5 # keep rating comment\r\n'));
  assert.ok(text.includes('# keep tags comment\r\n'));
  assert.ok(text.includes('# first tag\r\n'));
  assert.ok(text.includes('meta: {"team":"core","rev":3} # keep flow comment\r\n'));
  assert.ok(text.includes('# keep obsolete comment\r\n'));
  assert.ok(!text.includes('obsolete:'));

  const reparsed = parseDocument(patched, { path });
  assert.equal(reparsed.metadata.title, 'Custom Meta Doc');
  assert.equal(reparsed.authored.seo.title, 'SEO Title');
  assert.deepEqual(reparsed.customMeta, {
    author: 'Steffi',
    rating: 4.5,
    tags: ['docs', 'wordpress', 'static'],
    meta: { team: 'core', rev: 3 },
    added_flag: true,
    added_obj: { title: 'Nested reserved name ok', items: [1, 'two', null] },
  });

  // Removing every custom key leaves registered metadata intact
  const cleared = serializeDocument(reparsed, { customMeta: {} });
  const reparsedCleared = parseDocument(cleared, { path });
  assert.deepEqual(reparsedCleared.customMeta, {});
  assert.equal(reparsedCleared.metadata.title, 'Custom Meta Doc');
  assert.ok(cleared.toString().includes('# Top comment'));
  assert.ok(cleared.toString().includes('# keep author comment'));

  // Flow root frontmatter supports customMeta add/update/delete cleanly
  const flowDoc = parse("{title: Hi, author: 'Steffi', drop: 1}");
  const flowPatched = serializeDocument(flowDoc, {
    customMeta: { author: 'Alex', extra: [1, 2] },
  });
  assert.equal(flowPatched.toString(), "---\n{title: Hi, author: 'Alex', extra: [1,2]}\n---\nBody");
  assert.deepEqual(parseDocument(flowPatched, { path }).customMeta, { author: 'Alex', extra: [1, 2] });
});

test('customMeta synthesizes minimal frontmatter when absent and handles empty frontmatter blocks', () => {
  const noFm = parseDocument(Buffer.from('# Plain Heading\n\nBody.\n'), { path: 'docs/pages/plain.md' });
  assert.deepEqual(noFm.customMeta, {});

  // Empty customMeta on absent frontmatter adds NO frontmatter
  assert.strictEqual(serializeDocument(noFm, { customMeta: {} }), noFm.buffer);
  assert.strictEqual(serializeDocument(noFm, { customMeta: { title: 'Ignored' } }), noFm.buffer);

  // Adding customMeta synthesizes minimal frontmatter without adding title
  const synthesized = serializeDocument(noFm, {
    customMeta: { author: 'Steffi', tags: ['guide', 'intro'], config: { draft_note: 'v1' } },
  });
  assert.equal(
    synthesized.toString(),
    [
      '---',
      'author: Steffi',
      'tags:',
      '  - guide',
      '  - intro',
      'config:',
      '  draft_note: v1',
      '---',
      '',
      '# Plain Heading',
      '',
      'Body.',
      '',
    ].join('\n'),
  );
  const reparsed = parseDocument(synthesized, { path: 'docs/pages/plain.md' });
  assert.equal(reparsed.titleOrigin, 'h1');
  assert.equal(reparsed.metadata.title, 'Plain Heading');
  assert.deepEqual(reparsed.customMeta, { author: 'Steffi', tags: ['guide', 'intro'], config: { draft_note: 'v1' } });

  // Empty frontmatter block (`---\n---`) accepts customMeta via patchMetadata directly
  const emptyFm = parseDocument(Buffer.from('---\n---\n\nBody.\n'), { path });
  const front = patchMetadata(emptyFm, {}, { badge: 'beta' });
  assert.equal(front, '---\nbadge: beta\n---\n');
});

test('changing status back to publish or order back to 0 removes those keys while preserving untouched defaults and comments', () => {
  const src = '---\n# keep comment\ntitle: Guide\nstatus: draft\norder: 5\n---\n\nBody.\n';
  const doc = parseDocument(Buffer.from(src), { path });
  const reset = serializeDocument(doc, { metadata: { status: 'publish', order: 0 } }).toString();
  assert.equal(reset, '---\n# keep comment\ntitle: Guide\n---\n\nBody.\n');

  // Untouched explicit default status: publish / order: 0 stay preserved on unrelated edits
  const explicitDefault = '---\n# keep\ntitle: Guide\nstatus: publish\norder: 0\n---\n\nBody.\n';
  const docDefault = parseDocument(Buffer.from(explicitDefault), { path });
  const renamed = serializeDocument(docDefault, { metadata: { title: 'New Guide', status: 'publish', order: 0 } }).toString();
  assert.equal(renamed, explicitDefault.replace('title: Guide', 'title: New Guide'));
});

test('GD-73: mixed-case identities, case-insensitive folder hierarchy, case-only collisions, and out-of-scope slug/frontmatter boundaries', () => {
  for (const [docPath, expectedRoute, expectedTitle, opts] of [
    ['docs/pages/Index.MD', '/', 'Home'],
    ['docs/pages/Guides/Index.md', '/guides/', 'Guides'],
    ['docs/pages/Guides/Release-Notes.MD', '/guides/release-notes/', 'Release Notes'],
    ['docs/posts/Hello-World.MD', '/blog/2026/hello-world/', 'Hello World', { postTypes: { posts: { permalink: '/Blog/%year%/%postname%/' } }, date: '2026-05-09' }],
  ]) {
    assert.equal(documentIdentity(docPath, opts).route, expectedRoute);
    assert.equal(deriveFilenameTitle(docPath), expectedTitle);
  }

  const tree = validateTree([
    parse('title: Home', 'docs/pages/Index.md'),
    parse('title: Guides', 'docs/pages/Guides/Index.md'),
    parse('title: Setup', 'docs/pages/Guides/Setup.MD'),
    parse('title: Alt', 'docs/pages/alt.md'),
    parse('title: Leaf', 'docs/pages/Alt/Leaf.md'),
    parse('title: Deep', 'docs/pages/Ref/Deep.md'),
  ]);
  assert.deepEqual(
    tree.map((i) => [`${i.folder}/${i.stem}`, i.route, i.parent]),
    [
      ['pages/index', '/', null],
      ['pages/guides/index', '/guides/', null],
      ['pages/guides/setup', '/guides/setup/', 'guides/index'],
      ['pages/alt', '/alt/', null],
      ['pages/alt/leaf', '/alt/leaf/', 'alt'],
      ['pages/ref/deep', '/ref/deep/', 'ref/index'],
    ],
  );

  for (const [a, b, re] of [
    ['docs/pages/About.md', 'docs/pages/about.md', /Duplicate route \/about\//],
    ['docs/pages/About.md', 'docs/pages/About.MD', /Duplicate route \/about\//],
    ['docs/pages/Guides/a.md', 'docs/pages/guides/b.md', /Case-only folder collision/i],
    ['docs/pages/Guides/Sub/a.md', 'docs/pages/Guides/sub/b.md', /Case-only folder collision/i],
    ['docs/pages/guides/Index.md', 'docs/pages/Guides.md', /Duplicate route \/guides\//],
  ]) {
    assert.throws(() => validateTree([parse('title: A', a), parse('title: B', b)]), re);
  }

  for (const bad of [
    'docs/pages/My Page.md', 'docs/pages/My_Page.md', 'docs/pages/Über.md',
    'docs/pages/-Lead.md', 'docs/pages/Trail-.md', 'docs/pages/A--B.md',
    'docs/pages/Assets/Page.md', 'docs/pages/Pagefind.md', 'docs/Pages/About.md',
  ]) {
    assert.throws(() => documentIdentity(bad), `Expected documentIdentity("${bad}") to throw`);
  }

  const upperFm = parseDocument(Buffer.from('---\nTitle: Custom Upper\n---\n\nBody.\n'), { path: 'docs/pages/Release-Notes.md' });
  assert.equal(upperFm.metadata.title, 'Release Notes');
  assert.deepEqual(upperFm.customMeta, { Title: 'Custom Upper' });
});
