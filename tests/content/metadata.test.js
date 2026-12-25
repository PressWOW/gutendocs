import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseDocument,
  serializeDocument,
  validateTree,
  documentIdentity,
  normalizeSlug,
  normalizeStem,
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

test('null parents, omitted defaults, quoted strings, flow YAML and explicit scalar changes', () => {
  const doc = parse('title: A\nparent: null');
  assert.deepEqual(doc.metadata, { title: 'A', status: 'publish', order: 0, parent: null });
  const changed = serializeDocument(doc, { metadata: { title: 'true', order: 3, parent: 'guide/index' } });
  assert.equal(changed.toString(), '---\ntitle: "true"\nparent: guide/index\norder: 3\n---\nBody');
  assert.equal(
    serializeDocument(parse('{title: Hi}'), { metadata: { order: 5 } }).toString(),
    '---\n{title: Hi, order: 5}\n---\nBody',
  );
});

test('invalid YAML and invalid values report file, line and reason', () => {
  for (const [yaml, line, issue] of [
    ['title: " "', 2, /title/],
    ['title: 3', 2, /title/],
    ['title: Hi\ntitle: Bye', 3, /unique/],
    ['title: Hi\nstatus: archived', 3, /status/],
    ['title: Hi\nextra: !!str hello', 3, /tags/],
    ['title: Hi\nextra: &a hey\ncopy: *a', 3, /aliases/],
    ['title: Hi\nparent: ../a', 3, /slug/],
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

test('home, type roots, configured paths and portable segments', () => {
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
      stem: 'start',
      route: '/guides/start/',
    },
  );
  for (const bad of ['pages/assets/a', 'pages/pagefind', 'pages/Mixed', 'pages/../a', 'missing/a']) {
    assert.throws(() => route(bad), /docs\//);
  }
  assert.equal(normalizeSlug('abc-1'), 'abc-1');
  assert.throws(() => normalizeStem('a//b'), /slug/);
});

test('infer nearest index, exclude self, honor null and reject missing parents, cycles and collisions', () => {
  const page = (stem, parent) =>
    parse('title: A' + (parent === undefined ? '' : '\nparent: ' + parent), 'docs/pages/' + stem + '.md');
  const tree = validateTree([page('index'), page('a/index'), page('a/b/c'), page('a/d', null)]);
  assert.deepEqual(
    tree.map((item) => item.parent),
    [null, 'index', 'a/index', null],
  );
  assert.throws(() => validateTree([page('a', 'b')]), /a.md:3: Missing parent b/);
  assert.throws(() => validateTree([page('a', 'b'), page('b', 'a')]), /a.md:3: Parent cycle/);
  assert.throws(() => validateTree([page('a'), page('a/index')]), /a\/index.md:1: Duplicate route.*a.md/);
  assert.throws(
    () => validateTree([page('posts/x'), parse('title: X', 'docs/posts/x.md')]),
    /Duplicate route/,
  );
});

test('comments survive edits to block scalars and empty parent values', () => {
  const doc = parse('title: | # heading\n  Old\nparent: # root');
  const result = serializeDocument(doc, { metadata: { title: 'New', parent: 'intro' } });
  assert.equal(result.toString(), '---\ntitle: New # heading\nparent: intro # root\n---\nBody');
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

test('intentional empty seo.description and seo.title overrides preserve "" and suppress inherited project defaults', async () => {
  const { validateConfig, resolveEntryMetadata } = await import('../../src/config/index.js');
  const { applyDocumentHead } = await import('../../src/build/head.js');
  const { planDiscovery } = await import('../../src/build/discovery.js');
  const parse5 = await import('parse5');

  const src = [
    '---',
    'title: Plain Override',
    'seo:',
    '  title: ""',
    '  description: ""',
    '---',
    '',
    'Body text.',
    '',
  ].join('\n');

  const doc = parseDocument(Buffer.from(src), { path: 'docs/pages/override.md' });
  assert.equal(doc.authored.seo.title, '');
  assert.equal(doc.authored.seo.description, '');
  assert.strictEqual(serializeDocument(doc), doc.buffer);

  // Patching from a non-empty value to intentional "" writes quoted "" and round-trips cleanly
  const nonEmptyDoc = parseDocument(
    Buffer.from('---\ntitle: Plain Override\nseo:\n  description: Custom\n---\n\nBody.\n'),
    { path: 'docs/pages/override.md' },
  );
  const clearedBuf = serializeDocument(nonEmptyDoc, {
    metadata: { seo: { title: '', description: '' } },
  });
  const reparsed = parseDocument(clearedBuf, { path: 'docs/pages/override.md' });
  assert.equal(reparsed.authored.seo.title, '');
  assert.equal(reparsed.authored.seo.description, '');

  // Whitespace-only strings are still rejected as blank metadata
  assert.throws(
    () =>
      parseDocument(
        Buffer.from('---\ntitle: Bad\nseo:\n  description: "   "\n---\n\nBody.\n'),
        { path: 'docs/pages/bad.md' },
      ),
    /nonblank/i,
  );

  const cfg = validateConfig(
    {
      version: 1,
      title: 'Docs Site',
      siteUrl: 'https://example.org/',
      defaults: {
        feed: true,
        seo: {
          title: 'Default SEO Title',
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
  assert.equal(resolved.effective.seo.title, '');
  assert.equal(resolved.effective.seo.description, '');
  assert.equal(resolved.provenance['seo.title'], 'entry');
  assert.equal(resolved.provenance['seo.description'], 'entry');

  // Head emission suppresses inherited description and falls back <title> to document title (not defaults.seo.title)
  const ast = parse5.parse('<!doctype html><html><head><title>WP</title></head><body><main>Hi</main></body></html>');
  await applyDocumentHead(ast, {
    config: cfg,
    doc: { folder: 'pages', relPath: 'pages/override.md', route: '/override/', metadata: doc.metadata },
    resolved,
    outputRelPath: 'override/index.html',
  });
  const html = parse5.serialize(ast);
  assert.match(html, /<title>Plain Override<\/title>/);
  assert.doesNotMatch(html, /Default SEO Title/);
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
