import assert from 'node:assert/strict';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { extractTocAndStampHeadings } from '../../src/build/toc.js';
import { extractHeadingsFromHtml, extractHeadingsFromMarkdown, parseDocument, serializeDocument } from '../../src/content/index.js';
import { verifyDocumentRoundTrip } from '../../src/content/roundtrip.js';
import { projectDocumentForBridge } from '../../src/playground/documents.js';

const registry = discoverBlocks();
const HEADER = '---\ntitle: Inline Comments\n---\n';
const OPTS = { path: 'docs/pages/comments.md', directives: registry.directives, fencedCode: registry.fencedCode };
const comment = (note, inner) => `<span data-gd-comment="${encodeURIComponent(note)}" class="gd-comment">${inner}</span>`;
const tip = (text) => `<span data-gd-tip="${encodeURIComponent(text)}" data-gd-icon="info" class="gd-tooltip"></span>`;
const parse = (body, opts = {}) => parseDocument(Buffer.from(HEADER + body, 'utf8'), { ...OPTS, ...opts });
const parseRaw = (src) => parseDocument(Buffer.from(src, 'utf8'), OPTS);
const save = (doc, postContent) => serializeDocument(doc, { postContent }).toString('utf8');

test('inline comment conversion, mixed formatting, escaping, literal examples, and inverse round-trip', () => {
  const note = 'Verify "v2" <script>1</script> & a]b\\c';
  const doc = parse([
    ':comment[Verify "v2" <script>1</script> & a\\]b\\\\c]**Install** [guide](/guide/) `code[0]` :tooltip[Public help]:comment[]',
    '| Col |\n| :--- |\n| :comment[A \\| B \\] \\\\]Cell:comment[] |',
    'Escaped \\:comment[LitEsc]Text\\:comment[], code `:comment[LitCode]`, fence:\n\n```md\n:comment[LitFence]Body:comment[]\n```',
  ].join('\n\n') + '\n');
  assert.ok(doc.postContent.includes(comment(note, `<strong>Install</strong> <a href="/guide/">guide</a> <code>code[0]</code> ${tip('Public help')}`)));
  assert.ok(doc.postContent.includes(`>${comment('A | B ] \\', 'Cell')}</td>`));
  assert.doesNotMatch(doc.postContent, /<script>/i);
  const escIdx = doc.postContent.indexOf('Escaped');
  assert.ok(escIdx > 0);
  const literalTail = doc.postContent.slice(escIdx);
  assert.doesNotMatch(literalTail, /data-gd-comment|gd-comment/);
  for (const lit of [':comment[LitEsc]Text:comment[]', ':comment[LitCode]', ':comment[LitFence]Body:comment[]']) {
    assert.ok(literalTail.includes(lit), `Missing literal ${lit}`);
  }

  const empty = parseRaw(HEADER);
  const paraHtml = `<!-- wp:paragraph -->\n<p>${comment('C:\\d [x] & "q"', '<strong>Hi</strong> <a href="/x">link</a> ' + tip('Tip'))}</p>\n<!-- /wp:paragraph -->`;
  const paraMd = save(empty, paraHtml);
  assert.equal(paraMd, HEADER + ':comment[C:\\\\d [x\\] & "q"]**Hi** [link](/x) :tooltip[Tip]:comment[]\n');
  assert.equal(parseRaw(paraMd).postContent, paraHtml);

  const tblHtml = `<!-- wp:table -->\n<figure class="wp-block-table"><table class="has-fixed-layout"><thead><tr><th>H</th></tr></thead><tbody><tr><td>${comment('x | y \\ z]', 'Val')}</td></tr></tbody></table></figure>\n<!-- /wp:table -->`;
  const tblMd = save(empty, tblHtml);
  assert.ok(tblMd.includes(':comment[x \\| y \\\\ z\\]]Val:comment[]') && !tblMd.includes('\\\\|'));
  assert.equal(parseRaw(tblMd).postContent, tblHtml);
});

test('invalid comment markers fail with source line diagnostic', () => {
  for (const [bad, line] of [
    [':comment[note]', 6], [':comment[unclosed]text', 6], ['text :comment[]', 6],
    [':comment[empty]:comment[]', 6], [':comment[   ]x:comment[]', 6], [':comment[note]   :comment[]', 6],
    [':comment[a\nb]x:comment[]', 7], [':comment[outer]a :comment[inner]b:comment[]:comment[]', 6],
    ['**:comment[cross]bold**:comment[]', 6], [':comment[cross]first\n\nsecond:comment[]', 6],
  ]) {
    assert.throws(() => parse(`Line 4\n\n${bad}\n`), (err) => err?.line === line && new RegExp(`:${line}:`).test(err?.message ?? ''), bad);
  }
});

test('no-op byte preservation, same-paragraph edits alongside tooltips, headings, and promoted H1 title', () => {
  const source = [
    '\uFEFF---', 'title: Round Trip', '---', '',
    '__Intro__ :comment[Verify "v2" with Jo]**Install** [guide](/guide/) :tooltip[Public help] tail:comment[] and :tooltip[Side].', '',
    '## Section :comment[HiddenNote]Guide:comment[]', '', '+  Keep __item__', '',
  ].join('\r\n');
  const doc = parseRaw(source);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  assert.equal(save(doc, doc.postContent.replace(' and ', ' plus ')), source.replace(' and ', ' plus '));

  const edited = save(doc, doc.postContent.replace(encodeURIComponent('Verify "v2" with Jo'), encodeURIComponent('Updated note')));
  assert.ok(edited.includes(':comment[Updated note]**Install** [guide](/guide/) :tooltip[Public help] tail:comment[]'));
  assert.ok(edited.includes('__Intro__') && !edited.includes('<!-- wp:paragraph'));
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(edited)), []);

  const innerHtml = `<strong>Install</strong> <a href="/guide/">guide</a> ${tip('Public help')} tail`;
  const removed = save(doc, doc.postContent.replace(comment('Verify "v2" with Jo', innerHtml), innerHtml));
  assert.ok(!removed.includes('Verify "v2" with Jo') && !removed.includes('<!-- wp:paragraph'));
  assert.ok(removed.includes('**Install** [guide](/guide/) :tooltip[Public help] tail and :tooltip[Side].'));
  assert.ok(removed.includes('## Section :comment[HiddenNote]Guide:comment[]') && removed.includes('+  Keep __item__'));

  const mdH = extractHeadingsFromMarkdown(doc, { blocks: registry.blocks });
  assert.deepEqual(mdH.entries.map(({ level, id, text }) => ({ level, id, text })), [{ level: 2, id: 'section-guide', text: 'Section Guide' }]);
  assert.deepEqual(extractHeadingsFromHtml(`<main class="gd-prose">${doc.postContent}</main>`).entries, mdH.entries);
  const toc = extractTocAndStampHeadings(parse5.parse(`<!doctype html><html><body><main class="gd-prose">${doc.postContent}</main></body></html>`));
  assert.deepEqual(toc.entries, mdH.entries);
  assert.doesNotMatch(toc.tocHtml, /HiddenNote|gd-comment/i);

  const h1Src = '# :comment[secret]Start:comment[] :tooltip[Welcome]\n\nBody.\n';
  const h1 = parseDocument(Buffer.from(h1Src, 'utf8'), { ...OPTS, path: 'docs/pages/index.md' });
  assert.equal(h1.titleOrigin, 'h1');
  assert.equal(h1.metadata.title, 'Start');
  assert.doesNotMatch(h1.postContent, /secret|gd-comment/i);
  assert.equal(save(h1, h1.postContent.replace('Body.', 'Body updated.')), h1Src.replace('Body.', 'Body updated.'));
});

test('build bridge projection strips comments, preserves literal examples, and fails closed on unresolved markup', () => {
  const project = (rawPostContent) =>
    projectDocumentForBridge(
      { key: 'pages/comments', relPath: 'pages/comments.md', folder: 'pages', wpType: 'page', hierarchical: true, stem: 'comments', slug: 'comments', route: '/comments/', postId: 1, baseHash: 'h', metadata: { title: 'Comments' } },
      { rawPostContent, stripComments: true },
    ).postContent;

  const clean = project(parse(':comment[Secret]Keep **bold**:comment[] and \\:comment[Lit]x\\:comment[]\n\n```md title="Ex"\n:comment[LitCode]y:comment[]\n```\n').postContent);
  assert.ok(clean.includes('Keep <strong>bold</strong>') && clean.includes(':comment[Lit]x:comment[]') && clean.includes(':comment[LitCode]y:comment[]'));
  assert.doesNotMatch(clean, /Secret|data-gd-comment|class="gd-comment"/);

  for (const unresolved of [
    '<!-- wp:paragraph -->\n<p><span data-gd-comment="Secret" class="gd-comment" data-x="1">Leak</span></p>\n<!-- /wp:paragraph -->',
    '<!-- wp:paragraph {"className":"gd-comment"} -->\n<p>Leak</p>\n<!-- /wp:paragraph -->',
    '<!-- wp:gutendocs/callout {"title":"<span data-gd-comment=\\"Secret\\" class=\\"gd-comment\\">Leak</span>"} /-->',
  ]) {
    assert.throws(() => project(unresolved), /Unresolved inline comment/, unresolved);
  }
});
