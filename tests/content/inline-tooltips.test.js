import assert from 'node:assert/strict';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { extractTocAndStampHeadings } from '../../src/build/toc.js';
import {
  extractHeadingsFromHtml,
  extractHeadingsFromMarkdown,
  parseDocument,
  serializeDocument,
} from '../../src/content/index.js';
import { verifyDocumentRoundTrip } from '../../src/content/roundtrip.js';

const registry = discoverBlocks();
const HEADER = '---\ntitle: Inline Tooltips\n---\n';
const OPTS = { path: 'docs/pages/tooltips.md', directives: registry.directives, fencedCode: registry.fencedCode };
const tip = (text, icon = 'info') =>
  `<span data-gd-tip="${encodeURIComponent(text)}" data-gd-icon="${icon}" class="gd-tooltip"></span>`;
const parse = (body, opts = {}) => parseDocument(Buffer.from(HEADER + body, 'utf8'), { ...OPTS, ...opts });
const parseRaw = (src) => parseDocument(Buffer.from(src, 'utf8'), OPTS);
const save = (doc, postContent) => serializeDocument(doc, { postContent }).toString('utf8');
const edit = (doc, before, after) => {
  assert.ok(doc.postContent.includes(before), `Missing: ${before}`);
  return save(doc, doc.postContent.replace(before, () => after));
};
const noTip = (html, msg) => assert.doesNotMatch(html, /(?:class="[^"]*\bgd-tooltip\b|data-gd-tip=)/i, msg);

test('canonical tooltip syntax, icons, escaping, literal text, contexts, and UTF-8 byte spans', () => {
  const xss = '<script>alert("xss")</script> & <b>tag</b>';
  const mdPunctRaw = '**bold** *em* `code` [link\\](a.md) {icon=tip}';
  const mdPunct = '**bold** *em* `code` [link](a.md) {icon=tip}';
  const doc = parse([
    'Plain :tooltip[Plain text] term:tooltip[Attached] :tooltip[One]:tooltip[Two]{icon=tip} **b :tooltip[B]**.',
    'Run `gutendocs check`:tooltip[Validates files.] and see [CLI](./cli.md):tooltip[All flags.]{icon=help}.',
    'Icons: :tooltip[I]{icon=info} :tooltip[H]{icon=help} :tooltip[W]{icon=warning} :tooltip[T]{icon=tip}.',
    'Esc: :tooltip[a\\]b] :tooltip[C:\\\\docs\\\\] :tooltip[a\\\\\\]] :tooltip[ pad ] :tooltip[X] {icon=help}',
    `Lit: :tooltip[${xss}] | :tooltip[&amp; &lt;] | :tooltip[${mdPunctRaw}] | :tooltip[A | B] | :tooltip[Ümlaut 😃]`,
    '## Section :tooltip[H2]{icon=help}',
    '- UL :tooltip[UL]\n  1. OL :tooltip[OL]{icon=tip}',
    '> Quote :tooltip[BQ]{icon=help}',
    '| H :tooltip[A \\| B] | Plain |\n| :--- | ---: |\n| C :tooltip[C \\| D]{icon=warning} | V |',
    ':::note[Box]\nDir :tooltip[Dir]{icon=tip}.\n:::',
    '<!-- wp:group -->\n<div class="wp-block-group">\n\nGroup :tooltip[Grp].\n\n</div>\n<!-- /wp:group -->',
    '',
  ].join('\n\n'));
  const html = doc.postContent;
  for (const s of [
    `<p>Plain ${tip('Plain text')} term${tip('Attached')} ${tip('One')}${tip('Two', 'tip')} <strong>b ${tip('B')}</strong>.</p>`,
    `<p>Run <code>gutendocs check</code>${tip('Validates files.')} and see <a href="./cli.md">CLI</a>${tip('All flags.', 'help')}.</p>`,
    `<p>Icons: ${tip('I')} ${tip('H', 'help')} ${tip('W', 'warning')} ${tip('T', 'tip')}.</p>`,
    `<p>Esc: ${tip('a]b')} ${tip('C:\\docs\\')} ${tip('a\\]')} ${tip(' pad ')} ${tip('X')} {icon=help}</p>`,
    `<p>Lit: ${tip(xss)} | ${tip('&amp; &lt;')} | ${tip(mdPunct)} | ${tip('A | B')} | ${tip('Ümlaut 😃')}</p>`,
    `<h2 class="wp-block-heading">Section ${tip('H2', 'help')}</h2>`,
    `<li>UL ${tip('UL')}<!-- wp:list`,
    `<li>OL ${tip('OL', 'tip')}</li>`,
    `<p>Quote ${tip('BQ', 'help')}</p>`,
    `<th class="has-text-align-left" data-align="left">H ${tip('A | B')}</th>`,
    `<td class="has-text-align-left" data-align="left">C ${tip('C | D', 'warning')}</td>`,
    `<p>Dir ${tip('Dir', 'tip')}.</p>`,
    `<p>Group ${tip('Grp')}.</p>`,
  ]) assert.ok(html.includes(s), `Missing:\n${s}\nin:\n${html}`);
  assert.doesNotMatch(html, /<script>/i);

  const bom = parseRaw('\uFEFF---\r\ntitle: S\r\n---\r\n\r\nÜ :tooltip[C:\\\\p \\] ok]{icon=help} 😃\r\n\r\nEnd :tooltip[E]\r\n');
  const [s0, s1] = bom.spans.body.children;
  assert.equal(bom.buffer.subarray(s0.start, s0.end).toString('utf8'), 'Ü :tooltip[C:\\\\p \\] ok]{icon=help} 😃');
  assert.equal(bom.buffer.subarray(s1.start, s1.end).toString('utf8'), 'End :tooltip[E]');
});

test('escaped prefix, frontmatter, invalid/reserved forms, skip contexts, and scanner protection', () => {
  noTip(parse('\\:tooltip[Esc]').postContent, 'single backslash');
  assert.ok(parse('\\\\:tooltip[Active]').postContent.includes(`\\${tip('Active')}`));
  noTip(parse('\\\\\\:tooltip[Esc]').postContent, 'triple backslash');

  const fm = parseRaw('---\ntitle: T :tooltip[FM]\n---\n\nPlain.\n');
  assert.equal(fm.metadata.title, 'T :tooltip[FM]');
  noTip(fm.postContent, 'frontmatter');

  for (const s of [
    ':tooltip[]', ':tooltip[   ]', ':tooltip[a\nb]', ':tooltip[unclosed',
    ':tooltip[Bad]{icon=danger}', ':tooltip[Key]{foo=bar}',
    ':note[x]', ':tooltip [space]',
  ]) noTip(parse(s).postContent, s);
  assert.ok(parse(':tooltip[see [docs]]').postContent.includes(`${tip('see [docs')}]`));

  for (const s of [
    'Code `:tooltip[c]` span.', '```md\n:tooltip[f]\n```', '<div>\n:tooltip[h]\n</div>',
    '<!-- :tooltip[cm] -->', '![Alt :tooltip[a]](p.png)', '[:tooltip[l]](https://example.com)',
    'x <code>:tooltip[secret]</code>', 'x <a href="/">:tooltip[secret]</a>',
  ]) noTip(parse(s).postContent, s);

  for (const payload of ['<!-- wp:paragraph -->', '<pre>', '<script>', ':::note']) {
    const doc = parse(`Before :tooltip[${payload}] after.\n`);
    assert.equal(doc.tree.children.length, 1);
    assert.equal(doc.tree.children[0].name, 'core/paragraph');
    assert.strictEqual(serializeDocument(doc), doc.buffer);
    assert.deepEqual(verifyDocumentRoundTrip(doc), []);
  }
  const linkScanner = parse('[:tooltip[<!-- wp:paragraph -->]](a.md)\n');
  noTip(linkScanner.postContent, 'scanner payload inside link label');
  assert.equal(linkScanner.tree.children.length, 1);
  assert.equal(linkScanner.tree.children[0].name, 'core/paragraph');
  assert.strictEqual(serializeDocument(linkScanner), linkScanner.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(linkScanner), []);
});

test('inverse conversion omits default icon, handles URI edges, re-escapes, and rejects invalid markers', () => {
  const empty = parseRaw(HEADER);
  const icons = `<!-- wp:paragraph -->\n<p>${tip('A')} ${tip('B', 'help')} ${tip('C', 'warning')} ${tip('D', 'tip')}</p>\n<!-- /wp:paragraph -->`;
  assert.equal(save(empty, icons), HEADER + ':tooltip[A] :tooltip[B]{icon=help} :tooltip[C]{icon=warning} :tooltip[D]{icon=tip}\n');

  const uri = '<!-- wp:paragraph -->\n<p><span data-gd-tip="a%2520b%2Bc%20%C3%BC%20%7Bicon%3Dtip%7D" data-gd-icon="info" class="gd-tooltip"></span></p>\n<!-- /wp:paragraph -->';
  assert.equal(save(empty, uri), HEADER + ':tooltip[a%20b+c ü {icon=tip}]\n');

  const esc = `<!-- wp:paragraph -->\n<p>${tip('C:\\d | [x] <script>1</script>', 'warning')}</p>\n<!-- /wp:paragraph -->`;
  const escMd = save(empty, esc);
  assert.equal(escMd, HEADER + ':tooltip[C:\\\\d | [x\\] <script>1</script>]{icon=warning}\n');
  assert.equal(parseRaw(escMd).postContent, esc);

  const adj = `<!-- wp:paragraph -->\n<p>Run <code>gutendocs check</code>${tip('Validates files.')} and <a href="./cli.md">CLI</a>${tip('All flags.', 'help')}.</p>\n<!-- /wp:paragraph -->`;
  const adjMd = save(empty, adj);
  assert.equal(adjMd, HEADER + 'Run `gutendocs check`:tooltip[Validates files.] and [CLI](./cli.md):tooltip[All flags.]{icon=help}.\n');
  assert.equal(parseRaw(adjMd).postContent, adj);

  const tbl = `<!-- wp:table -->\n<figure class="wp-block-table"><table class="has-fixed-layout"><thead><tr><th>H</th></tr></thead><tbody><tr><td>${tip('x | y \\ z]', 'help')}</td></tr></tbody></table></figure>\n<!-- /wp:table -->`;
  const tblMd = save(empty, tbl);
  assert.ok(tblMd.includes(':tooltip[x \\| y \\\\ z\\]]{icon=help}') && !tblMd.includes('\\\\|'));
  assert.equal(parseRaw(tblMd).postContent, tbl);

  for (const m of [
    '<span data-gd-tip="%E0%A4%A" data-gd-icon="info" class="gd-tooltip"></span>',
    '<span data-gd-tip="Hi" data-gd-icon="info" class="gd-tooltip">text</span>',
    '<span data-gd-tip="" data-gd-icon="info" class="gd-tooltip"></span>',
    '<span data-gd-tip="a%0Ab" data-gd-icon="info" class="gd-tooltip"></span>',
    '<span data-gd-tip="Hi" data-gd-icon="danger" class="gd-tooltip"></span>',
    '<span class="gd-tooltip" data-gd-tip="Hi" data-gd-icon="info"></span>',
  ]) {
    const out = save(empty, `<!-- wp:paragraph -->\n<p>Safe ${m} end.</p>\n<!-- /wp:paragraph -->`);
    assert.ok(!out.includes(':tooltip[') && out.includes('Safe ') && out.includes(' end.'), m);
  }
});

test('patch, round-trip, headings, TOC, and H1 title preserve untouched Markdown cleanly', () => {
  const source = [
    '\uFEFF---', 'title: Round Trip', '---', '',
    '__Intro__ _text_ :tooltip[Default] and :tooltip[Warn]{icon=warning} :tooltip[Tip]{icon=tip}.', '',
    'Run `gutendocs check`:tooltip[Validates files.] or see [CLI](./cli.md):tooltip[All flags.]{icon=help}.', '',
    'First :tooltip[Same] and __mid__ :tooltip[Same] end.', '',
    '## Architecture :tooltip[Hidden]{icon=help}', '',
    '+  List __bold__ :tooltip[Item tip]', '',
    '> Quote _note_ :tooltip[BQ tip]{icon=warning}', '',
    '| Term | Note |', '| :--- | :--- |', '| A | :tooltip[A \\| B] |', '',
    ':::note[Box]', 'Body :tooltip[Dir]{icon=help}.', ':::', '',
  ].join('\r\n');
  const doc = parseRaw(source);
  assert.strictEqual(serializeDocument(doc), doc.buffer);
  assert.deepEqual(verifyDocumentRoundTrip(doc), []);

  assert.equal(edit(doc, 'Intro', 'Opening'), source.replace('__Intro__', '__Opening__'));
  assert.equal(edit(doc, ' and ', ' plus '), source.replace(' and ', ' plus '));
  const both = save(doc, doc.postContent.replace('Intro', 'Opening').replace(' and <span', ' plus <span'));
  assert.ok(both.includes('**Opening** *text* :tooltip[Default]') && both.includes('__mid__ :tooltip[Same]'));
  assert.ok(both.includes('\r\n') && !both.includes('<!-- wp:paragraph'));
  assert.deepEqual(verifyDocumentRoundTrip(parseRaw(both)), []);

  const last = doc.postContent.lastIndexOf(tip('Same'));
  assert.equal(edit(doc, tip('Same'), tip('One')), source.replace('First :tooltip[Same]', 'First :tooltip[One]'));
  assert.equal(save(doc, doc.postContent.slice(0, last) + tip('Two') + doc.postContent.slice(last + tip('Same').length)), source.replace('__mid__ :tooltip[Same]', '__mid__ :tooltip[Two]'));
  assert.equal(save(doc, doc.postContent.slice(0, last) + doc.postContent.slice(last + tip('Same').length)), source.replace('__mid__ :tooltip[Same]', '__mid__ '));
  assert.ok(edit(doc, tip('Default'), tip('Default', 'warning')).includes(':tooltip[Default]{icon=warning}'));
  assert.ok(edit(doc, tip('Warn', 'warning'), tip('Warn')).includes(':tooltip[Warn] :tooltip[Tip]{icon=tip}.'));
  const adjEdit = edit(doc, tip('Validates files.'), tip('Validates all files.', 'tip'));
  assert.equal(adjEdit, source.replace('`gutendocs check`:tooltip[Validates files.]', '`gutendocs check`:tooltip[Validates all files.]{icon=tip}'));
  const linkEdit = edit(doc, tip('All flags.', 'help'), tip('Every flag.'));
  assert.equal(linkEdit, source.replace('[CLI](./cli.md):tooltip[All flags.]{icon=help}', '[CLI](./cli.md):tooltip[Every flag.]'));

  const listIns = edit(doc, 'List ', `List ${tip('New')} `);
  assert.ok(listIns.includes('+  List :tooltip[New] __bold__') && !listIns.includes('<!-- wp:list'));
  assert.equal(edit(doc, 'Quote ', 'Quoted '), source.replace('> Quote ', '> Quoted '));
  const tblNb = edit(doc, 'data-align="left">A</td>', 'data-align="left">Alpha</td>');
  const tblPipe = edit(doc, tip('A | B'), tip('A | B | C'));
  assert.ok(tblNb.includes('| Alpha | :tooltip[A \\| B] |') && tblPipe.includes('| A | :tooltip[A \\| B \\| C] |'));
  assert.doesNotMatch(tblNb + tblPipe, /<!-- wp:table|\\\\\|/);

  const mdH = extractHeadingsFromMarkdown(doc, { blocks: registry.blocks });
  assert.deepEqual(mdH.entries.map(({ level, id, text }) => ({ level, id, text })), [{ level: 2, id: 'architecture', text: 'Architecture' }]);
  assert.deepEqual(extractHeadingsFromHtml(`<main class="gd-prose">${doc.postContent}</main>`).entries, mdH.entries);
  const toc = extractTocAndStampHeadings(parse5.parse(`<!doctype html><html><body><main class="gd-prose">${doc.postContent}</main></body></html>`));
  assert.deepEqual(toc.entries, mdH.entries);
  assert.doesNotMatch(toc.tocHtml, /Hidden|gd-tooltip/i);

  const h1 = parseDocument(Buffer.from('# Start :tooltip[Welcome]\n\nBody.\n', 'utf8'), { ...OPTS, path: 'docs/pages/index.md' });
  assert.equal(h1.titleOrigin, 'h1');
  assert.equal(h1.metadata.title, 'Start');
  noTip(h1.postContent, 'H1 marker excluded from body');
});
