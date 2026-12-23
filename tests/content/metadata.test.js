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
    ['order: 0', 2, /title/],
    ['title: " "', 2, /title/],
    ['title: 3', 2, /title/],
    ['title: Hi\ntitle: Bye', 3, /unique/],
    ['title: Hi\nstatus: pending', 3, /status/],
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
  for (const text of ['Body', '---\ntitle: Hi', Buffer.from([255])]) {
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
