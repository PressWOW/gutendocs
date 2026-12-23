import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../../src/config/index.js';
import {
  DocumentStoreError as ContentDocumentStoreError,
  scanProjectDocuments as contentScanProjectDocuments,
  sha256Hex as contentSha256Hex,
} from '../../src/content/discovery.js';
import * as contentIds from '../../src/content/ids.js';
import {
  DocumentStore,
  DocumentStoreError,
  FileIpcServer,
  loadContentAdapter,
  scanProjectDocuments,
  sha256Hex,
} from '../../src/playground/index.js';
import * as playgroundIds from '../../src/playground/ids.js';

function createTempProject(rawConfig = { version: 1, title: 'Impact Docs' }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-rename-impact-'));
  const config = validateConfig(rawConfig, { projectRoot: dir });
  mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
  return { dir, config };
}

test('playground compat wrappers preserve DocumentStoreError class identity and re-exports', () => {
  assert.equal(DocumentStoreError, ContentDocumentStoreError);
  assert.equal(scanProjectDocuments, contentScanProjectDocuments);
  assert.equal(sha256Hex, contentSha256Hex);
  for (const name of [
    'POST_ID_MIN',
    'POST_ID_RANGE',
    'POST_ID_MAX',
    'compareUtf8Bytes',
    'computeBasePostId',
    'allocateDeterministicPostIds',
    'validateStem',
    'computeCanonicalRoute',
    'stemToSlug',
    'computeRenamedStem',
  ]) {
    assert.equal(playgroundIds[name], contentIds[name], `ids export ${name} must match`);
  }
});

test('DocumentStore.impact reports duplicate incoming links across folders, drafts, self-links, alias hits, .md paths, parent keys, and outgoing relative assets', async () => {
  const { dir, config } = createTempProject({
    version: 1,
    title: 'Impact Docs',
    postTypes: {
      guides: { type: 'guide', label: 'Guides', hierarchical: true },
    },
  });

  try {
    const adapter = await loadContentAdapter();
    mkdirSync(path.join(dir, 'docs', 'pages', 'getting-started', 'assets'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });

    writeFileSync(
      path.join(dir, 'docs', 'pages', 'getting-started', 'assets', 'hero.png'),
      Buffer.from('fake-png-data'),
    );

    const targetPath = path.join(dir, 'docs', 'pages', 'getting-started', 'install.md');
    writeFileSync(
      targetPath,
      [
        '---',
        'title: Install',
        'aliases:',
        '  - /old-install/',
        '---',
        '',
        'See [self](/getting-started/install/) and ![Hero](./assets/hero.png).',
        '',
      ].join('\n'),
      'utf8',
    );

    const homePath = path.join(dir, 'docs', 'pages', 'index.md');
    writeFileSync(
      homePath,
      [
        '---',
        'title: Home',
        '---',
        '',
        'First [install link](/getting-started/install/) and second [duplicate](/getting-started/install/#step-1).',
        '',
        'Also [relative md](./getting-started/install.md).',
        '',
      ].join('\n'),
      'utf8',
    );

    const postPath = path.join(dir, 'docs', 'posts', 'release.md');
    writeFileSync(
      postPath,
      [
        '---',
        'title: Release Notes',
        '---',
        '',
        'Via alias: [legacy](/old-install/).',
        '',
      ].join('\n'),
      'utf8',
    );

    const draftPath = path.join(dir, 'docs', 'guides', 'wip.md');
    writeFileSync(
      draftPath,
      [
        '---',
        'title: Draft Guide',
        'status: draft',
        '---',
        '',
        'Draft links to [install](/getting-started/install/).',
        '',
      ].join('\n'),
      'utf8',
    );

    const childPath = path.join(dir, 'docs', 'pages', 'getting-started', 'next.md');
    writeFileSync(
      childPath,
      [
        '---',
        'title: Next Step',
        'parent: getting-started/install',
        '---',
        '',
        'Child page.',
        '',
      ].join('\n'),
      'utf8',
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();

    const doc = store.byKey.get('pages/getting-started/install');
    // 1. With explicit child present: blockers are populated and parent key is flagged with aliasHelps === false
    const blockedImpactRes = store.impact({
      oldKey: 'pages/getting-started/install',
      proposedKey: 'pages/setup/install',
      baseHash: doc.baseHash,
    });
    assert.equal(blockedImpactRes.status, 'ok');
    assert.ok(blockedImpactRes.report.blockers.length > 0, 'explicit children must produce a blocker');
    assert.ok(
      blockedImpactRes.report.incoming.some(
        (r) => r.sourceKey === 'pages/getting-started/next' && r.kind === 'parent' && r.aliasHelps === false,
      ),
      'explicit parent reference must have aliasHelps === false',
    );

    // 2. Remove explicit child to verify unblocked report with canKeepAlias === true
    rmSync(childPath);
    const impactRes = store.impact({
      oldKey: 'pages/getting-started/install',
      proposedKey: 'pages/setup/install',
      baseHash: doc.baseHash,
    });

    assert.equal(impactRes.status, 'ok');
    assert.equal(impactRes.currentHash, doc.baseHash);
    const { report } = impactRes;
    assert.equal(report.oldRoute, '/getting-started/install/');
    assert.equal(report.proposedRoute, '/setup/install/');
    assert.equal(report.canKeepAlias, true);
    assert.deepEqual(report.blockers, []);
    assert.match(report.snapshotDigest, /^[a-f0-9]{64}$/);

    // Duplicate incoming URL links in pages/index.md must both be reported with aliasHelps === true
    const homeUrlHits = report.incoming.filter(
      (r) => r.sourceKey === 'pages/index' && r.kind === 'url' && r.aliasHelps === true,
    );
    assert.equal(homeUrlHits.length, 2, 'duplicate incoming links must both appear');

    // Relative .md path must be reported with aliasHelps === false
    const mdPathHits = report.incoming.filter(
      (r) => r.sourceKey === 'pages/index' && r.kind === 'markdown' && r.aliasHelps === false && /install\.md/.test(r.rawTarget || ''),
    );
    assert.equal(mdPathHits.length, 1, 'relative .md incoming reference must have aliasHelps === false');

    // Draft incoming reference must be included
    assert.ok(
      report.incoming.some((r) => r.sourceKey === 'guides/wip'),
      'draft document incoming reference must be reported',
    );

    // Self-link must be included
    assert.ok(
      report.incoming.some((r) => r.sourceKey === 'pages/getting-started/install'),
      'self-link must be reported',
    );

    // Alias hit in posts/release.md must be included
    assert.ok(
      report.incoming.some((r) => r.sourceKey === 'posts/release'),
      'incoming link via existing alias must be reported',
    );

    // Outgoing relative asset whose resolution changes across folders must be reported
    assert.ok(
      report.outgoing.some((r) => /hero\.png/.test(r.rawTarget || '') && r.aliasHelps === false),
      'outgoing relative asset on folder move must be reported',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent disk graph change during review returns IMPACT_STALE with fresh report and never edits referring files', async () => {
  const { dir, config } = createTempProject();
  try {
    const adapter = await loadContentAdapter();
    const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
    const targetPath = path.join(dir, 'docs', 'pages', 'old-guide.md');
    const originalIndex = '---\ntitle: Home\n---\n\nSee [Old Guide](/old-guide/).\n';
    writeFileSync(indexPath, originalIndex, 'utf8');
    writeFileSync(
      targetPath,
      '---\n# keep comment\ntitle: Old Guide\ncustomKey: preserve-me\n---\n\nOriginal body.\n',
      'utf8',
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();
    const doc = store.byKey.get('pages/old-guide');

    // 1. Fetch initial impact report
    const impact1 = store.impact({
      oldKey: 'pages/old-guide',
      proposedKey: 'pages/new-guide',
      baseHash: doc.baseHash,
    });
    assert.equal(impact1.status, 'ok');
    const digest1 = impact1.report.snapshotDigest;

    // 2. While user is reviewing, another file on disk adds a brand new link to /old-guide/
    const addedNotePath = path.join(dir, 'docs', 'pages', 'faq.md');
    const faqContent = '---\ntitle: FAQ\n---\n\nCheck [the old guide](/old-guide/).\n';
    writeFileSync(addedNotePath, faqContent, 'utf8');

    // 3. Attempting save with omitted snapshotDigest OR stale snapshotDigest MUST fail with IMPACT_STALE + fresh report
    const missingDigestSave = await store.save({
      key: 'pages/old-guide',
      newKey: 'pages/new-guide',
      baseHash: doc.baseHash,
      snapshotDigest: null,
      keepOldUrlAsAlias: true,
      metadata: { title: 'New Guide', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(missingDigestSave.status, 'conflict');
    assert.equal(missingDigestSave.code, 'IMPACT_STALE');
    assert.ok(missingDigestSave.report);
    assert.equal(existsSync(targetPath), true, 'source must remain untouched when snapshotDigest is omitted');

    const staleSave = await store.save({
      key: 'pages/old-guide',
      newKey: 'pages/new-guide',
      baseHash: doc.baseHash,
      snapshotDigest: digest1,
      keepOldUrlAsAlias: true,
      metadata: { title: 'New Guide', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(staleSave.status, 'conflict');
    assert.equal(staleSave.code, 'IMPACT_STALE');
    assert.ok(staleSave.report);
    assert.notEqual(staleSave.report.snapshotDigest, digest1);
    assert.ok(staleSave.report.incoming.some((r) => r.sourceKey === 'pages/faq'));
    assert.equal(existsSync(targetPath), true, 'source must remain untouched on IMPACT_STALE');
    assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'new-guide.md')), false);

    // 3b. Modifying an existing referring file on disk during confirmation also returns IMPACT_STALE
    const editedIndexContent = `${originalIndex}\nAnother [dup](/old-guide/).\n`;
    writeFileSync(indexPath, editedIndexContent, 'utf8');
    const editedRefSave = await store.save({
      key: 'pages/old-guide',
      newKey: 'pages/new-guide',
      baseHash: doc.baseHash,
      snapshotDigest: staleSave.report.snapshotDigest,
      keepOldUrlAsAlias: true,
      metadata: { title: 'New Guide', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(editedRefSave.status, 'conflict');
    assert.equal(editedRefSave.code, 'IMPACT_STALE');
    assert.notEqual(editedRefSave.report.snapshotDigest, staleSave.report.snapshotDigest);
    assert.equal(existsSync(targetPath), true, 'source must remain untouched when referring file changes');
    // Restore original index bytes before final confirmed save
    writeFileSync(indexPath, originalIndex, 'utf8');
    const refreshedImpact = store.impact({
      oldKey: 'pages/old-guide',
      proposedKey: 'pages/new-guide',
      baseHash: doc.baseHash,
    });
    assert.equal(refreshedImpact.status, 'ok');

    // 4. Confirming with the fresh snapshotDigest succeeds and appends /old-guide/ byte-preservingly
    const confirmedSave = await store.save({
      key: 'pages/old-guide',
      newKey: 'pages/new-guide',
      baseHash: doc.baseHash,
      snapshotDigest: refreshedImpact.report.snapshotDigest,
      keepOldUrlAsAlias: true,
      metadata: { title: 'New Guide', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(confirmedSave.status, 'ok');
    assert.equal(confirmedSave.key, 'pages/new-guide');
    assert.equal(confirmedSave.previousKey, 'pages/old-guide');
    assert.equal(confirmedSave.route, '/new-guide/');
    assert.deepEqual(confirmedSave.metadata.aliases, ['/old-guide/']);
    assert.equal(existsSync(targetPath), false);

    const movedText = readFileSync(path.join(dir, 'docs', 'pages', 'new-guide.md'), 'utf8');
    assert.match(movedText, /# keep comment/, 'YAML comments must be preserved');
    assert.match(movedText, /customKey: preserve-me/, 'unknown YAML keys must be preserved');
    assert.match(movedText, /\/old-guide\//, 'old URL alias must be written to frontmatter');

    // Referring Markdown files MUST NOT be edited implicitly!
    assert.equal(readFileSync(indexPath, 'utf8'), originalIndex);
    assert.equal(readFileSync(addedNotePath, 'utf8'), faqContent);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source file changed on disk returns BASE_HASH_CONFLICT in both impact() and save()', async () => {
  const { dir, config } = createTempProject();
  try {
    const adapter = await loadContentAdapter();
    const pagePath = path.join(dir, 'docs', 'pages', 'alpha.md');
    writeFileSync(pagePath, '---\ntitle: Alpha\n---\n\nInitial.\n', 'utf8');

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();
    const staleHash = store.byKey.get('pages/alpha').baseHash;

    // External edit on disk
    const externalBytes = Buffer.from('---\ntitle: Alpha External\n---\n\nChanged on disk.\n', 'utf8');
    writeFileSync(pagePath, externalBytes);
    const freshHash = sha256Hex(externalBytes);

    const impactConflict = store.impact({
      oldKey: 'pages/alpha',
      proposedKey: 'pages/beta',
      baseHash: staleHash,
    });
    assert.equal(impactConflict.status, 'conflict');
    assert.equal(impactConflict.code, 'BASE_HASH_CONFLICT');
    assert.equal(impactConflict.currentHash, freshHash);
    assert.ok(impactConflict.report, 'conflict impact should include fresh report for reconciliation');

    const saveConflict = await store.save({
      key: 'pages/alpha',
      newKey: 'pages/beta',
      baseHash: staleHash,
      snapshotDigest: impactConflict.report.snapshotDigest,
      metadata: { title: 'Beta', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph -->\n<p>Unsaved edits.</p>\n<!-- /wp:paragraph -->',
    });
    assert.equal(saveConflict.status, 'conflict');
    assert.equal(saveConflict.code, 'BASE_HASH_CONFLICT');
    assert.equal(saveConflict.currentHash, freshHash);
    assert.deepEqual(readFileSync(pagePath), externalBytes, 'disk file must remain intact');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('within-type folder move rebases contained relative assets and blocks escaping or symlinked assets', async () => {
  const { dir, config } = createTempProject();
  try {
    const adapter = await loadContentAdapter();
    mkdirSync(path.join(dir, 'docs', 'pages', 'guides', 'assets'), { recursive: true });
    const assetPath = path.join(dir, 'docs', 'pages', 'guides', 'assets', 'diagram.png');
    writeFileSync(assetPath, Buffer.from('png-bytes'));

    // Contained asset move succeeds and rebases src, srcset, and featuredImage/seo.image
    const docPath = path.join(dir, 'docs', 'pages', 'guides', 'install.md');
    writeFileSync(
      docPath,
      [
        '---',
        'title: Install',
        '---',
        '',
        '![Diagram](./assets/diagram.png)',
        '',
      ].join('\n'),
      'utf8',
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();
    const doc = store.byKey.get('pages/guides/install');

    const impact = store.impact({
      oldKey: 'pages/guides/install',
      proposedKey: 'pages/setup/v2/install',
      baseHash: doc.baseHash,
    });
    assert.equal(impact.status, 'ok');

    const moveRes = await store.save({
      key: 'pages/guides/install',
      newKey: 'pages/setup/v2/install',
      baseHash: doc.baseHash,
      snapshotDigest: impact.report.snapshotDigest,
      metadata: { title: 'Install', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(moveRes.status, 'ok');
    assert.equal(moveRes.key, 'pages/setup/v2/install');
    const movedFile = path.join(dir, 'docs', 'pages', 'setup', 'v2', 'install.md');
    assert.equal(existsSync(movedFile), true);
    assert.equal(existsSync(docPath), false);
    const movedText = readFileSync(movedFile, 'utf8');
    assert.match(movedText, /\.\.\/\.\.\/guides\/assets\/diagram\.png/);

    // Escaping relative asset MUST be blocked before touching disk
    const outsideAsset = path.join(dir, 'secret.png');
    writeFileSync(outsideAsset, Buffer.from('secret'));
    const badDocPath = path.join(dir, 'docs', 'pages', 'guides', 'unsafe.md');
    writeFileSync(
      badDocPath,
      '---\ntitle: Unsafe\n---\n\n![Escape](../../../secret.png)\n',
      'utf8',
    );
    store.rescan();
    const badDoc = store.byKey.get('pages/guides/unsafe');
    const badImpact = store.impact({
      oldKey: 'pages/guides/unsafe',
      proposedKey: 'pages/setup/unsafe',
      baseHash: badDoc.baseHash,
    });
    assert.equal(badImpact.status, 'ok');
    assert.ok(badImpact.report.blockers.length > 0, 'escaping asset must surface as blocker in impact()');

    const badSave = await store.save({
      key: 'pages/guides/unsafe',
      newKey: 'pages/setup/unsafe',
      baseHash: badDoc.baseHash,
      snapshotDigest: badImpact.report.snapshotDigest,
      metadata: { title: 'Unsafe', status: 'publish', order: 0 },
      postContent: badDoc.postContent,
    });
    assert.equal(badSave.status, 'conflict');
    assert.equal(badSave.code, 'RENAME_BLOCKED');
    assert.equal(existsSync(badDocPath), true);
    assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'setup', 'unsafe.md')), false);

    // Symlink asset MUST also be blocked
    const linkAsset = path.join(dir, 'docs', 'pages', 'guides', 'assets', 'linked.png');
    symlinkSync(outsideAsset, linkAsset);
    const symDocPath = path.join(dir, 'docs', 'pages', 'guides', 'sym.md');
    writeFileSync(
      symDocPath,
      '---\ntitle: Symlink Doc\n---\n\n![Sym](./assets/linked.png)\n',
      'utf8',
    );
    store.rescan();
    const symDoc = store.byKey.get('pages/guides/sym');
    const symImpact = store.impact({
      oldKey: 'pages/guides/sym',
      proposedKey: 'pages/setup/sym',
      baseHash: symDoc.baseHash,
    });
    const symSave = await store.save({
      key: 'pages/guides/sym',
      newKey: 'pages/setup/sym',
      baseHash: symDoc.baseHash,
      snapshotDigest: symImpact.report.snapshotDigest,
      metadata: { title: 'Symlink Doc', status: 'publish', order: 0 },
      postContent: symDoc.postContent,
    });
    assert.equal(symSave.status, 'conflict');
    assert.equal(symSave.code, 'RENAME_BLOCKED');
    assert.equal(existsSync(symDocPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hard stops block cross-type moves, symlink destinations, route collisions, explicit children, and invalid aliases without inventing aliases on v1 docs', async () => {
  const { dir, config } = createTempProject();
  try {
    const adapter = await loadContentAdapter();
    mkdirSync(path.join(dir, 'docs', 'pages', 'topic'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

    const v1Path = path.join(dir, 'docs', 'pages', 'plain.md');
    writeFileSync(v1Path, '---\ntitle: Plain V1\n---\n\nHello.\n', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'topic', 'index.md'), '---\ntitle: Topic\n---\n\nT.\n', 'utf8');
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'parent-page.md'),
      '---\ntitle: Parent\n---\n\nP.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'child-page.md'),
      '---\ntitle: Child\nparent: parent-page\n---\n\nC.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\n---\n\nHome.\n',
      'utf8',
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();

    // 1. Regular save on v1 doc must NOT invent empty `aliases: []`
    const v1Doc = store.byKey.get('pages/plain');
    const v1Save = await store.save({
      key: 'pages/plain',
      baseHash: v1Doc.baseHash,
      metadata: { title: 'Plain V1 Updated', status: 'publish', order: 0 },
      postContent: v1Doc.postContent,
    });
    assert.equal(v1Save.status, 'ok');
    assert.doesNotMatch(readFileSync(v1Path, 'utf8'), /^aliases:/m);

    // 2. Cross-type move is rejected
    const crossType = await store.save({
      key: 'pages/plain',
      newKey: 'posts/plain',
      baseHash: v1Save.currentHash,
      snapshotDigest: 'a'.repeat(64),
      metadata: { title: 'Plain', status: 'publish', order: 0 },
      postContent: v1Doc.postContent,
    });
    assert.equal(crossType.status, 'invalid');
    assert.match(crossType.message, /different content types/i);

    // 3. Route collision (pages/topic.md vs pages/topic/index.md -> /topic/)
    const routeCollision = await store.save({
      key: 'pages/plain',
      newKey: 'pages/topic',
      baseHash: v1Save.currentHash,
      snapshotDigest: 'a'.repeat(64),
      metadata: { title: 'Topic Clash', status: 'publish', order: 0 },
      postContent: v1Doc.postContent,
    });
    assert.equal(routeCollision.status, 'conflict');
    assert.equal(routeCollision.code, 'RENAME_BLOCKED');

    // 4. Dangling symlink at destination is rejected
    const symlinkDst = path.join(dir, 'docs', 'pages', 'sym-target.md');
    symlinkSync(path.join(dir, 'nonexistent.md'), symlinkDst);
    const symBlocked = await store.save({
      key: 'pages/plain',
      newKey: 'pages/sym-target',
      baseHash: v1Save.currentHash,
      snapshotDigest: 'a'.repeat(64),
      metadata: { title: 'Sym Target', status: 'publish', order: 0 },
      postContent: v1Doc.postContent,
    });
    assert.equal(symBlocked.status, 'invalid');
    assert.match(symBlocked.message, /symbolic link/i);

    // 5. Explicit children block rename
    const parentDoc = store.byKey.get('pages/parent-page');
    const parentBlocked = await store.save({
      key: 'pages/parent-page',
      newKey: 'pages/parent-moved',
      baseHash: parentDoc.baseHash,
      snapshotDigest: 'a'.repeat(64),
      metadata: { title: 'Parent', status: 'publish', order: 0 },
      postContent: parentDoc.postContent,
    });
    assert.equal(parentBlocked.status, 'conflict');
    assert.equal(parentBlocked.code, 'RENAME_BLOCKED');
    assert.deepEqual(parentBlocked.affectedReferences?.explicitChildren, ['pages/child-page']);

    // 6. keepOldUrlAsAlias rejected cleanly when alias cannot be kept (e.g. root `/` or collision)
    const homeDoc = store.byKey.get('pages/index');
    const homeImpact = store.impact({
      oldKey: 'pages/index',
      proposedKey: 'pages/home-moved',
      baseHash: homeDoc.baseHash,
    });
    if (!homeImpact.report.canKeepAlias) {
      const homeAliasRes = await store.save({
        key: 'pages/index',
        newKey: 'pages/home-moved',
        baseHash: homeDoc.baseHash,
        snapshotDigest: homeImpact.report.snapshotDigest,
        keepOldUrlAsAlias: true,
        metadata: { title: 'Home Moved', status: 'publish', order: 0 },
        postContent: homeDoc.postContent,
      });
      assert.equal(homeAliasRes.status, 'invalid');
      assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'index.md')), true);
    }

    // 7. Invalid candidate alias on save (colliding with live route `/topic/`) is rejected before disk write
    const plainImpact = store.impact({
      oldKey: 'pages/plain',
      proposedKey: 'pages/plain-moved',
      baseHash: v1Save.currentHash,
    });
    const invalidAliasMove = await store.save({
      key: 'pages/plain',
      newKey: 'pages/plain-moved',
      baseHash: v1Save.currentHash,
      snapshotDigest: plainImpact.report.snapshotDigest,
      metadata: {
        title: 'Plain Moved',
        status: 'publish',
        order: 0,
        aliases: ['/topic/'],
      },
      postContent: v1Doc.postContent,
    });
    assert.equal(invalidAliasMove.status, 'invalid');
    assert.equal(invalidAliasMove.code, 'ALIAS_INVALID');
    assert.equal(existsSync(v1Path), true);
    assert.equal(existsSync(path.join(dir, 'docs', 'pages', 'plain-moved.md')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interrupted rename journal recovery cleans completed moves and preserves intact source on partial write', async () => {
  const { dir, config } = createTempProject();
  try {
    const adapter = await loadContentAdapter();
    mkdirSync(path.join(dir, '.gutendocs', 'journal'), { recursive: true });

    const doneOld = path.join(dir, 'docs', 'pages', 'done-old.md');
    const doneNew = path.join(dir, 'docs', 'pages', 'done-new.md');
    const oldBytes = Buffer.from('---\ntitle: Done\n---\n\nBody.\n', 'utf8');
    const newBytes = Buffer.from('---\ntitle: Done\naliases:\n  - /done-old/\n---\n\nBody.\n', 'utf8');
    writeFileSync(doneOld, oldBytes);
    writeFileSync(doneNew, newBytes);
    writeFileSync(
      path.join(dir, '.gutendocs', 'journal', 'rename-done.json'),
      JSON.stringify({
        op: 'rename',
        oldPath: doneOld,
        newPath: doneNew,
        oldHash: sha256Hex(oldBytes),
        newHash: sha256Hex(newBytes),
      }),
    );

    const partialOld = path.join(dir, 'docs', 'pages', 'partial-old.md');
    const partialNew = path.join(dir, 'docs', 'pages', 'partial-new.md');
    const keepBytes = Buffer.from('---\ntitle: Keep\n---\n\nIntact.\n', 'utf8');
    writeFileSync(partialOld, keepBytes);
    writeFileSync(partialNew, Buffer.from('corrupt-partial'));
    writeFileSync(
      path.join(dir, '.gutendocs', 'journal', 'rename-partial.json'),
      JSON.stringify({
        op: 'rename',
        oldPath: partialOld,
        newPath: partialNew,
        oldHash: sha256Hex(keepBytes),
        newHash: sha256Hex(Buffer.from('---\ntitle: Expected\n---\n\nFull.\n', 'utf8')),
      }),
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();

    assert.equal(existsSync(doneOld), false);
    assert.equal(existsSync(doneNew), true);
    assert.equal(existsSync(partialOld), true);
    assert.equal(existsSync(partialNew), false);
    assert.equal(readdirSync(path.join(dir, '.gutendocs', 'journal')).length, 0);

    // Displaced partial bytes are preserved in .gutendocs/recovery/ and in-memory index matches recovered disk state
    const recoveryDir = path.join(dir, '.gutendocs', 'recovery');
    assert.equal(existsSync(recoveryDir), true);
    const recoveryFiles = readdirSync(recoveryDir);
    assert.equal(recoveryFiles.length, 1);
    assert.equal(readFileSync(path.join(recoveryDir, recoveryFiles[0]), 'utf8'), 'corrupt-partial');

    assert.equal(store.byKey.has('pages/done-old'), false);
    assert.deepEqual(store.byKey.get('pages/done-new')?.metadata.aliases, ['/done-old/']);
    assert.ok(store.byKey.has('pages/partial-old'));
    assert.equal(store.byKey.has('pages/partial-new'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FileIpcServer accepts impact operation and forwards snapshotDigest and keepOldUrlAsAlias on save', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-ipc-impact-'));
  const received = [];
  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId: 'sess-impact-1',
    pollIntervalMs: 10,
    handler: async (env) => {
      received.push(env);
      if (env.operation === 'impact') {
        return {
          status: 'ok',
          currentHash: 'a'.repeat(64),
          report: {
            oldKey: env.key,
            proposedKey: env.payload.proposedKey,
            snapshotDigest: 'b'.repeat(64),
            incoming: [],
            outgoing: [],
            blockers: [],
            canKeepAlias: true,
          },
        };
      }
      if (env.operation === 'save') {
        return {
          status: 'ok',
          key: env.payload.newKey,
          currentHash: 'c'.repeat(64),
          echoedDigest: env.payload.snapshotDigest,
          echoedKeepAlias: env.payload.keepOldUrlAsAlias,
        };
      }
      return { status: 'invalid', currentHash: null };
    },
  });
  server.start();

  async function sendAndWait(filename, envelope) {
    const tmp = path.join(dir, 'inbox', `.tmp-${filename}`);
    const dst = path.join(dir, 'inbox', filename);
    writeFileSync(tmp, JSON.stringify(envelope), 'utf8');
    renameSync(tmp, dst);

    const outPath = path.join(dir, 'outbox', filename);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (existsSync(outPath)) {
        const data = JSON.parse(readFileSync(outPath, 'utf8'));
        rmSync(outPath, { force: true });
        return data;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${filename}`);
  }

  try {
    const impactReply = await sendAndWait('req_impact_001.json', {
      version: 1,
      session: 'sess-impact-1',
      requestId: 'req_impact_001',
      operation: 'impact',
      key: 'pages/old',
      baseHash: 'a'.repeat(64),
      payload: { proposedKey: 'pages/new' },
    });
    assert.equal(impactReply.status, 'ok');
    assert.equal(impactReply.report.snapshotDigest, 'b'.repeat(64));

    const saveReply = await sendAndWait('req_save_move_001.json', {
      version: 1,
      session: 'sess-impact-1',
      requestId: 'req_save_move_001',
      operation: 'save',
      key: 'pages/old',
      baseHash: 'a'.repeat(64),
      payload: {
        newKey: 'pages/new',
        snapshotDigest: 'b'.repeat(64),
        keepOldUrlAsAlias: true,
        metadata: { title: 'New' },
        postContent: '',
      },
    });
    assert.equal(saveReply.status, 'ok');
    assert.equal(saveReply.echoedDigest, 'b'.repeat(64));
    assert.equal(saveReply.echoedKeepAlias, true);
    assert.equal(received.length, 2);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('combined GD-14/GD-15 move preserves existing aliases, appends old URL when keepOldUrlAsAlias is true, rebases metadata assets, and refreshes document overrides snapshot', async () => {
  const { dir, config } = createTempProject({
    version: 1,
    title: 'Combined Move Docs',
    postTypes: {
      guides: { type: 'guide', label: 'Guides', hierarchical: true },
    },
    defaults: { seo: { description: 'Site desc' }, feed: true },
  });

  try {
    const adapter = await loadContentAdapter();
    const guidesDir = path.join(dir, 'docs', 'guides');
    const assetsDir = path.join(guidesDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(path.join(assetsDir, 'hero.png'), 'hero');
    writeFileSync(path.join(assetsDir, 'social.png'), 'social');

    const srcPath = path.join(guidesDir, 'install.md');
    writeFileSync(
      srcPath,
      [
        '---',
        'title: Install',
        'seo:',
        '  title: Old SEO Title',
        '  image: ./assets/social.png',
        'featuredImage: ./assets/hero.png',
        'aliases:',
        '  - /v1-setup/',
        '---',
        '',
        'Install body.',
        '',
      ].join('\n'),
      'utf8',
    );

    const store = new DocumentStore({ config, contentAdapter: adapter });
    store.initialize();
    const initial = store.byKey.get('guides/install');

    const impact = store.impact({
      oldKey: 'guides/install',
      proposedKey: 'guides/getting-started/install',
      baseHash: initial.baseHash,
    });
    assert.equal(impact.status, 'ok');

    // Move without overriding sidebar fields: must preserve existing /v1-setup/, append /guides/install/, and rebase both images
    const moved = await store.save({
      key: 'guides/install',
      newKey: 'guides/getting-started/install',
      baseHash: initial.baseHash,
      snapshotDigest: impact.report.snapshotDigest,
      keepOldUrlAsAlias: true,
      metadata: { title: 'Install', status: 'publish', order: 0 },
      postContent: initial.postContent,
    });

    assert.equal(moved.status, 'ok');
    assert.equal(moved.key, 'guides/getting-started/install');
    assert.equal(moved.route, '/guides/getting-started/install/');
    assert.deepEqual(moved.document.overrides.aliases, ['/v1-setup/', '/guides/install/']);
    assert.equal(moved.document.overrides.seo.title, 'Old SEO Title');
    assert.equal(moved.document.overrides.seo.image, '../assets/social.png');
    assert.equal(moved.document.featuredImage, 'guides/assets/hero.png');
    assert.equal(moved.document.inherited.seo.description, 'Site desc');

    const movedText = readFileSync(path.join(guidesDir, 'getting-started', 'install.md'), 'utf8');
    assert.ok(movedText.includes('  - /v1-setup/\n'));
    assert.ok(movedText.includes('  - /guides/install/\n'));
    assert.ok(movedText.includes('featuredImage: ../assets/hero.png\n'));
    assert.ok(movedText.includes('  image: ../assets/social.png\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
