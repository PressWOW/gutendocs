import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ConfigError,
  getReservedOutputPaths,
  getSiteUrlBasePath,
  joinSiteUrl,
  normalizeSiteUrl,
  stripSiteUrlPrefix,
  validateConfig,
} from '../../src/config/index.js';
import {
  AliasError,
  DIAGNOSTIC_CODES,
  metadataLocation,
  normalizeAlias,
  normalizeAliasRoute,
  parseDocument,
  serializeDocument,
  validateAliases,
} from '../../src/content/index.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-alias-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeDoc({
  key,
  route,
  relPath,
  status = 'publish',
  aliases,
  extraYaml = '',
  targetRoute,
  rawAliases = false,
}) {
  const aliasYaml = Array.isArray(aliases)
    ? `aliases:\n${aliases.map((a) => `  - ${JSON.stringify(a)}`).join('\n')}\n`
    : '';
  const source = `---\ntitle: ${key}\nstatus: ${status}\n${aliasYaml}${extraYaml}---\nBody\n`;
  const parsed = parseDocument(Buffer.from(source), {
    path: relPath,
    collectDiagnostics: rawAliases,
  });
  const doc = {
    key,
    route,
    relPath,
    metadata: rawAliases ? { ...parsed.metadata, aliases } : parsed.metadata,
    lines: parsed.lines,
    locations: parsed.locations,
    parsedDocument: parsed,
  };
  if (targetRoute !== undefined) doc.targetRoute = targetRoute;
  return doc;
}

test('config siteUrl helpers and reserved output paths validation', () => {
  assert.equal(normalizeSiteUrl('https://example.org'), 'https://example.org/');
  assert.equal(normalizeSiteUrl('https://example.org/manual'), 'https://example.org/manual/');
  assert.equal(normalizeSiteUrl('http://docs.example.org:8080/v1/'), 'http://docs.example.org:8080/v1/');

  for (const bad of [
    '',
    '   ',
    ' https://example.org/',
    'https://example.org///',
    'ftp://example.org/',
    'https://user:pass@example.org/',
    'https://example.org/?a=1',
    'https://example.org/?',
    'https://example.org/#top',
    'https://example.org/#',
    'http://localhost/',
    'http://sub.localhost:3000/',
    'http://127.0.0.1/',
    'http://127.0.1.1:8080/',
    'http://[::1]/',
    'http://0.0.0.0/',
    'https://example.org/a//b/',
    '/relative/path/',
  ]) {
    assert.throws(
      () => normalizeSiteUrl(bad),
      (err) => err instanceof ConfigError && err.key === 'siteUrl',
      `Expected siteUrl "${bad}" to be rejected`,
    );
  }

  assert.equal(getSiteUrlBasePath(null), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: null }), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: 'https://example.org/' }), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: 'https://example.org/manual/' }), '/manual/');

  assert.equal(joinSiteUrl(null, '/guides/'), null);
  assert.equal(joinSiteUrl('https://example.org/', '/'), 'https://example.org/');
  assert.equal(joinSiteUrl('https://example.org/manual/', '/'), 'https://example.org/manual/');
  assert.equal(
    joinSiteUrl('https://example.org/manual/', '/guides/install/'),
    'https://example.org/manual/guides/install/',
  );
  assert.equal(
    joinSiteUrl('https://example.org/manual/', 'sitemap.xml'),
    'https://example.org/manual/sitemap.xml',
  );

  assert.equal(
    stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual/guides/install/?a=1#top'),
    '/guides/install/?a=1#top',
  );
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual'), '/');
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual/'), '/');
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual-v2/foo'), null);
  assert.equal(stripSiteUrlPrefix('https://example.org/', 'https://example.org/about/#team'), '/about/#team');
  assert.equal(stripSiteUrlPrefix('https://example.org/', 'https://other.org/about/'), null);
  assert.equal(stripSiteUrlPrefix('https://example.org/', '/about/'), null);

  withTempDir((dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Docs',
        siteUrl: 'https://example.org/manual',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      { projectRoot: dir },
    );

    assert.equal(cfg.siteUrl, 'https://example.org/manual/');

    const reserved = getReservedOutputPaths(cfg);
    for (const expected of [
      'assets',
      'pagefind',
      'sitemap.xml',
      'robots.txt',
      'feed.xml',
      'pages/feed.xml',
      'posts/feed.xml',
      'guides/feed.xml',
    ]) {
      assert.ok(reserved.has(expected), `Expected reserved path "${expected}"`);
    }
  });
});

test('normalizeAliasRoute accepts valid literal routes and rejects all invalid / reserved patterns', () => {
  assert.equal(normalizeAliasRoute('/old'), '/old/');
  assert.equal(normalizeAliasRoute('/old/'), '/old/');
  assert.equal(normalizeAliasRoute('/guides/getting-started-2'), '/guides/getting-started-2/');
  assert.equal(normalizeAliasRoute('/UpperCase/'), '/uppercase/');
  assert.equal(normalizeAlias('/Old-Path/Setup'), '/old-path/setup/');
  assert.equal(normalizeAlias('/'), '/');

  const invalidCases = [
    '',
    'old-page',
    ' /old/',
    '/old/ ',
    '/old page/',
    'https://example.org/old/',
    'http://example.org/old/',
    '//example.org/old/',
    'mailto:hi@example.org',
    '/old/?foo=1',
    '/old/#section',
    '/old/%20space/',
    '/old/%2f/',
    '/old/*',
    '/old\\path/',
    '/old//nested/',
    '/./old/',
    '/../old/',
    '/old/../new/',
    '/snake_case/',
    '/-leading/',
    '/trailing-/',
    '/double--hyphen/',
    '/file.html',
  ];

  for (const raw of invalidCases) {
    assert.throws(
      () => normalizeAlias(raw),
      (err) => err instanceof AliasError && err.code === DIAGNOSTIC_CODES.ALIAS_INVALID,
      `Expected normalizeAlias("${raw}") to fail with alias-invalid`,
    );
    assert.throws(
      () => normalizeAliasRoute(raw),
      (err) => err instanceof SyntaxError && err.code === 'metadata-invalid',
      `Expected normalizeAliasRoute("${raw}") to fail with metadata-invalid`,
    );
  }

  const reservedCases = [
    '/assets/',
    '/assets/logo/',
    '/pagefind/',
    '/pagefind/index/',
    '/sitemap.xml',
    '/robots.txt',
    '/feed.xml',
    '/posts/feed.xml',
    '/guides/feed.xml',
  ];

  for (const raw of reservedCases) {
    assert.throws(
      () => normalizeAlias(raw, ['guides/feed.xml']),
      (err) => err instanceof AliasError && err.code === DIAGNOSTIC_CODES.ALIAS_COLLISION,
      `Expected normalizeAlias("${raw}") to fail with alias-collision`,
    );
  }
});

test('validateAliases detects every alias error class and withholds draft aliases from published redirects', () => {
  const docs = [
    makeDoc({
      key: 'pages/install',
      route: '/install/',
      relPath: 'pages/install.md',
      aliases: ['/setup', '/guides/setup/'],
    }),
    makeDoc({
      key: 'pages/draft-guide',
      route: '/draft-guide/',
      relPath: 'pages/draft-guide.md',
      status: 'draft',
      aliases: ['/old-draft/'],
    }),
  ];

  const ok = validateAliases(docs);
  assert.equal(ok.diagnostics.length, 0);
  assert.deepEqual(ok.redirects, [
    { from: '/guides/setup/', to: '/install/', status: 301 },
    { from: '/setup/', to: '/install/', status: 301 },
  ]);
  assert.equal(ok.aliasMap.size, 3);
  assert.equal(ok.aliasMap.get('/old-draft/').ownerStatus, 'draft');
  assert.equal(ok.aliasMap.get('/setup/').ownerKey, 'pages/install');

  // Invalid syntax + reserved path + self redirect + duplicate within & across docs + live collision
  const errorDocs = [
    makeDoc({
      key: 'pages/a',
      route: '/a/',
      relPath: 'pages/a.md',
      rawAliases: true,
      aliases: [
        'https://external.example/x',
        '/sitemap.xml',
        '/a/',
        '/dup',
        '/dup/',
        '/shared/',
        '/draft-live/',
      ],
    }),
    makeDoc({
      key: 'pages/b',
      route: '/b/',
      relPath: 'pages/b.md',
      aliases: ['/shared'],
    }),
    makeDoc({
      key: 'pages/draft-live',
      route: '/draft-live/',
      relPath: 'pages/draft-live.md',
      status: 'draft',
    }),
  ];

  const bad = validateAliases(errorDocs);
  const codes = bad.diagnostics.map((d) => `${d.file}:${d.line}:${d.code}:${d.target}`);
  assert.ok(codes.some((c) => c.includes('pages/a.md:5:alias-invalid:https://external.example/x')));
  assert.ok(codes.some((c) => c.includes('pages/a.md:6:alias-collision:/sitemap.xml')));
  assert.ok(codes.some((c) => c.includes('pages/a.md:7:alias-self:/a/')));
  assert.ok(codes.some((c) => c.includes('pages/a.md:9:alias-duplicate:/dup/')));
  assert.ok(codes.some((c) => c.includes('pages/a.md:11:alias-collision:/draft-live/')));
  assert.ok(codes.some((c) => c.includes('pages/b.md:5:alias-duplicate:/shared/')));

  // Redirect cycle (checked before chain!)
  const cycleDocs = [
    makeDoc({ key: 'pages/a', route: '/a/', relPath: 'pages/a.md', aliases: ['/b/'] }),
    makeDoc({ key: 'pages/b', route: '/b/', relPath: 'pages/b.md', aliases: ['/a/'] }),
  ];
  const cycleRes = validateAliases(cycleDocs);
  assert.ok(cycleRes.diagnostics.every((d) => d.code === DIAGNOSTIC_CODES.ALIAS_CYCLE));
  assert.equal(cycleRes.diagnostics.length, 2);
  assert.equal(cycleRes.redirects.length, 0);

  // Redirect chain (/c/ -> /b/ -> /a/)
  const chainDocs = [
    makeDoc({ key: 'pages/a', route: '/a/', relPath: 'pages/a.md', aliases: ['/b/'] }),
    makeDoc({ key: 'pages/b', route: '/b/', relPath: 'pages/b.md', aliases: ['/c/'] }),
  ];
  const chainRes = validateAliases(chainDocs);
  assert.ok(chainRes.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.ALIAS_CHAIN && d.target === '/c/'));
  assert.ok(chainRes.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.ALIAS_COLLISION && d.target === '/b/'));

  // Dead target
  const deadDocs = [
    makeDoc({
      key: 'pages/orphan',
      route: '/orphan/',
      relPath: 'pages/orphan.md',
      aliases: ['/legacy/'],
      targetRoute: '/missing-dest/',
    }),
  ];
  const deadRes = validateAliases(deadDocs);
  assert.equal(deadRes.diagnostics.length, 1);
  assert.equal(deadRes.diagnostics[0].code, DIAGNOSTIC_CODES.ALIAS_DEAD_TARGET);

  // Standalone published live route collision (no chain involved)
  const pubCollisionDocs = [
    makeDoc({ key: 'pages/a', route: '/a/', relPath: 'pages/a.md', aliases: ['/b/'] }),
    makeDoc({ key: 'pages/b', route: '/b/', relPath: 'pages/b.md' }),
  ];
  const pubCollisionRes = validateAliases(pubCollisionDocs);
  assert.equal(pubCollisionRes.diagnostics.length, 1);
  assert.equal(pubCollisionRes.diagnostics[0].code, DIAGNOSTIC_CODES.ALIAS_COLLISION);
  assert.equal(pubCollisionRes.diagnostics[0].file, 'pages/a.md');
  assert.equal(pubCollisionRes.diagnostics[0].line, 5);
  assert.equal(pubCollisionRes.redirects.length, 0);

  // 3-node redirect cycle (/a/ -> /b/ -> /c/ -> /a/)
  const threeCycleDocs = [
    makeDoc({ key: 'pages/a', route: '/a/', relPath: 'pages/a.md', aliases: ['/b/'] }),
    makeDoc({ key: 'pages/b', route: '/b/', relPath: 'pages/b.md', aliases: ['/c/'] }),
    makeDoc({ key: 'pages/c', route: '/c/', relPath: 'pages/c.md', aliases: ['/a/'] }),
  ];
  const threeCycleRes = validateAliases(threeCycleDocs);
  assert.equal(threeCycleRes.diagnostics.length, 3);
  assert.ok(threeCycleRes.diagnostics.every((d) => d.code === DIAGNOSTIC_CODES.ALIAS_CYCLE));
  assert.equal(threeCycleRes.redirects.length, 0);

  // Invalid aliases on a draft document are validated and reported while never emitting to redirects
  const draftBadDocs = [
    makeDoc({ key: 'pages/live', route: '/live/', relPath: 'pages/live.md' }),
    makeDoc({
      key: 'pages/draft',
      route: '/draft/',
      relPath: 'pages/draft.md',
      status: 'draft',
      rawAliases: true,
      aliases: ['https://external.example/draft', '/live/', '/valid-draft-alias/'],
    }),
  ];
  const draftBadRes = validateAliases(draftBadDocs);
  assert.equal(draftBadRes.redirects.length, 0);
  assert.ok(
    draftBadRes.diagnostics.some(
      (d) =>
        d.file === 'pages/draft.md' &&
        d.code === DIAGNOSTIC_CODES.ALIAS_INVALID &&
        d.target === 'https://external.example/draft',
    ),
  );
  assert.ok(
    draftBadRes.diagnostics.some(
      (d) =>
        d.file === 'pages/draft.md' &&
        d.code === DIAGNOSTIC_CODES.ALIAS_COLLISION &&
        d.target === '/live/',
    ),
  );
  assert.equal(draftBadRes.aliasMap.get('/valid-draft-alias/')?.ownerStatus, 'draft');
});

test('YAML frontmatter parses aliases, tracks locations, rejects YAML *alias syntax, and rejects non-sequence/non-string', () => {
  const file = 'docs/pages/guide.md';
  const source = [
    '---',
    'title: Guide',
    'aliases:',
    '  - /old-guide/',
    "  - '/legacy'",
    '---',
    'Body',
  ].join('\n');

  const doc = parseDocument(Buffer.from(source), { path: file });
  assert.deepEqual(doc.metadata.aliases, ['/old-guide/', '/legacy/']);
  assert.deepEqual(metadataLocation(doc, 'aliases'), { line: 3, column: 1 });
  assert.deepEqual(metadataLocation(doc, 'aliases[0]'), { line: 4, column: 5 });
  assert.deepEqual(metadataLocation(doc, 'aliases[1]'), { line: 5, column: 5 });

  // Reject YAML *alias / &anchor even when `aliases` field is used
  assert.throws(
    () =>
      parseDocument(
        Buffer.from('---\ntitle: Guide\nbase: &a /old/\naliases:\n  - *a\n---\nBody\n'),
        { path: file },
      ),
    /tags, anchors and aliases/,
  );

  // Reject non-sequence aliases
  assert.throws(
    () => parseDocument(Buffer.from('---\ntitle: Guide\naliases: /old/\n---\nBody\n'), { path: file }),
    (err) => err.path === file && err.line === 3 && /list/i.test(err.message),
  );

  // Reject non-string item in aliases
  assert.throws(
    () => parseDocument(Buffer.from('---\ntitle: Guide\naliases:\n  - /ok/\n  - 42\n---\nBody\n'), { path: file }),
    (err) => err.path === file && err.line === 5 && /string/i.test(err.message),
  );
});

test('byte-preserving surgical YAML sequence patching for aliases (BOM, CRLF, comments, quotes, flow/block, fail-closed)', () => {
  // 1. Block sequence: BOM + CRLF + unknown keys + comments + mixed quotes
  const original =
    "\uFEFF---\r\n" +
    "extra: keep # sibling\r\n" +
    "title: 'Install'\r\n" +
    "# before aliases\r\n" +
    "aliases:\r\n" +
    "  - '/old-setup' # keep inline comment\r\n" +
    '  - "/legacy/"\r\n' +
    "# after aliases\r\n" +
    "---\r\n" +
    "Body\r\n";

  const doc = parseDocument(Buffer.from(original), { path: 'docs/pages/install.md' });

  // No-op matching by normalized route returns exact original Buffer reference
  const noop = serializeDocument(doc, { metadata: { aliases: ['/old-setup/', '/legacy/'] } });
  assert.equal(noop, doc.buffer);

  // Append preserves all existing lines, BOM, CRLF, quoting, and comments byte-for-byte
  const appended = serializeDocument(doc, {
    metadata: { aliases: ['/old-setup/', '/legacy/', '/v1-install/'] },
  });
  assert.equal(
    appended.toString(),
    original.replace(
      '  - "/legacy/"\r\n',
      '  - "/legacy/"\r\n  - /v1-install/\r\n',
    ),
  );

  // Deleting an uncommented item preserves kept item's quoting and inline comment
  const deletedSecond = serializeDocument(doc, {
    metadata: { aliases: ['/old-setup/'] },
  });
  assert.equal(deletedSecond.toString(), original.replace('  - "/legacy/"\r\n', ''));

  // Deleting a commented item preserves the comment rather than dropping it
  const deletedCommented = serializeDocument(doc, { metadata: { aliases: ['/legacy/'] } });
  assert.match(deletedCommented.toString(), /# keep inline comment/);
  assert.match(deletedCommented.toString(), /"\/legacy\/"/);

  // Clearing to [] preserves inline comments and reparses cleanly
  const clearedWithComment = serializeDocument(doc, { metadata: { aliases: [] } });
  assert.match(clearedWithComment.toString(), /# keep inline comment/);
  assert.deepEqual(
    parseDocument(clearedWithComment, { path: 'docs/pages/install.md' }).metadata.aliases,
    [],
  );

  // 2. Removing aliases via undefined preserves adjacent comments when no inner comments exist
  const removableSource =
    "---\n" +
    "title: Install\n" +
    "# before\n" +
    "aliases:\n" +
    "  - /old/\n" +
    "# after\n" +
    "---\n" +
    "Body\n";
  const removableDoc = parseDocument(Buffer.from(removableSource), { path: 'docs/pages/install.md' });
  const removed = serializeDocument(removableDoc, { metadata: { aliases: undefined } });
  assert.equal(removed.toString(), '---\ntitle: Install\n# before\n# after\n---\nBody\n');

  // 3. Adding aliases to a document without aliases
  const plainDoc = parseDocument(Buffer.from('---\ntitle: Install\n---\nBody\n'), {
    path: 'docs/pages/install.md',
  });
  const added = serializeDocument(plainDoc, { metadata: { aliases: ['/old-install/'] } });
  assert.equal(added.toString(), '---\ntitle: Install\naliases:\n  - /old-install/\n---\nBody\n');

  // 4. Flow sequence & flow mapping
  const flowSeqDoc = parseDocument(
    Buffer.from("---\ntitle: Install\naliases: ['/old', /legacy/]\n---\nBody\n"),
    { path: 'docs/pages/install.md' },
  );
  assert.equal(
    serializeDocument(flowSeqDoc, { metadata: { aliases: ['/old/', '/legacy'] } }),
    flowSeqDoc.buffer,
  );
  assert.equal(
    serializeDocument(flowSeqDoc, { metadata: { aliases: ['/old/', '/fresh/'] } }).toString(),
    "---\ntitle: Install\naliases: ['/old', /fresh/]\n---\nBody\n",
  );
  assert.equal(
    serializeDocument(flowSeqDoc, { metadata: { aliases: undefined } }).toString(),
    '---\ntitle: Install\n---\nBody\n',
  );

  const flowMapDoc = parseDocument(
    Buffer.from('---\n{title: Install}\n---\nBody\n'),
    { path: 'docs/pages/install.md' },
  );
  assert.equal(
    serializeDocument(flowMapDoc, { metadata: { aliases: ['/old/'] } }).toString(),
    '---\n{title: Install, aliases: [/old/]}\n---\nBody\n',
  );
});

test('GD-73: uppercase aliases normalize to lowercase and catch case-only duplicates, self-route, and reserved collisions', () => {
  for (const [list, code] of [
    [['/Assets/', '/Assets/Logo/', '/Pagefind/', '/Pagefind/Index/', '/Sitemap.xml', '/Robots.txt', '/Feed.xml'], DIAGNOSTIC_CODES.ALIAS_COLLISION],
    [['/My Path/', '/My_Path/', '/Über/', '/-Bad/', '/Bad-/', '/A--B/'], DIAGNOSTIC_CODES.ALIAS_INVALID],
  ]) {
    for (const raw of list) {
      assert.throws(() => normalizeAlias(raw), (err) => err instanceof AliasError && err.code === code, `Expected "${raw}" -> ${code}`);
    }
  }

  const validRes = validateAliases([
    makeDoc({ key: 'pages/guides/release-notes', route: '/guides/release-notes/', relPath: 'pages/Guides/Release-Notes.MD', aliases: ['/Old-Path/Setup', '/Legacy/Notes/'] }),
  ]);
  assert.equal(validRes.diagnostics.length, 0);
  assert.deepEqual(validRes.redirects, [
    { from: '/legacy/notes/', to: '/guides/release-notes/', status: 301 },
    { from: '/old-path/setup/', to: '/guides/release-notes/', status: 301 },
  ]);

  assert.throws(
    () => makeDoc({ key: 'pages/guides/setup', route: '/guides/setup/', relPath: 'pages/Guides/Setup.md', aliases: ['/Old-Path/', '/old-path/'] }),
    /Duplicate alias route "\/old-path\/"/,
  );

  const badRes = validateAliases([
    makeDoc({ key: 'pages/guides/setup', route: '/guides/setup/', relPath: 'pages/Guides/Setup.md', aliases: ['/Guides/Setup/', '/Shared-Old/'] }),
    makeDoc({ key: 'pages/other', route: '/other/', relPath: 'pages/Other.md', aliases: ['/shared-old/', '/GUIDES/SETUP/'] }),
  ]);
  const codes = new Set(badRes.diagnostics.map((d) => `${d.code}:${d.target}`));
  for (const expected of [
    `${DIAGNOSTIC_CODES.ALIAS_SELF}:/guides/setup/`,
    `${DIAGNOSTIC_CODES.ALIAS_DUPLICATE}:/shared-old/`,
    `${DIAGNOSTIC_CODES.ALIAS_COLLISION}:/guides/setup/`,
  ]) {
    assert.ok(codes.has(expected), `Expected ${expected} in ${JSON.stringify([...codes])}`);
  }
});
