import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import {
  commitReorder,
  DocumentStore,
  sha256Hex,
  writeFileAtomic,
} from '../../src/playground/documents.js';
import {
  compareSiblings,
  planReorder,
  validateParent,
} from '../../src/playground/page-ordering.js';

function withTempProject(fn, configOverrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-page-order-'));
  const cfg = validateConfig({ version: 1, title: 'Ordering Test', ...configOverrides }, { projectRoot: dir });
  mkdirSync(path.join(cfg.paths.docs, 'pages'), { recursive: true });
  return Promise.resolve()
    .then(() => fn(dir, cfg))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function snapshotKnown(store, wpType) {
  return Object.fromEntries(
    store.documents.filter((doc) => doc.wpType === wpType).map((doc) => [doc.key, doc.baseHash]),
  );
}

function makeDoc(key, { title, order = 0, parentKey = null, postId = 1, stem = key.replace(/^[^/]+\//, '') } = {}) {
  return {
    key,
    folder: key.split('/')[0],
    stem,
    slug: stem.split('/').at(-1),
    parentKey,
    postId,
    metadata: { title, order },
  };
}

function applyPlannedChanges(docs, changes) {
  const updates = new Map(changes.map(({ doc, metadata }) => [doc.key, metadata]));
  return docs.map((doc) => {
    const patch = updates.get(doc.key);
    if (!patch) return doc;
    const nextMeta = { ...doc.metadata };
    let nextParentKey = doc.parentKey;
    if (Object.prototype.hasOwnProperty.call(patch, 'order')) {
      nextMeta.order = patch.order;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'parent')) {
      nextParentKey = patch.parent === null ? null : `pages/${patch.parent}`;
    }
    return { ...doc, parentKey: nextParentKey, metadata: nextMeta };
  });
}

test('compareSiblings and validateParent enforce order ASC, case-insensitive title tie-break, postId/key fallback, and cycle/missing rejection', () => {
  const unordered = [
    makeDoc('pages/gamma', { title: 'Gamma', order: 0, postId: 1 }),
    makeDoc('pages/beta', { title: 'beta', order: 0, postId: 2 }),
    makeDoc('pages/alpha', { title: 'Alpha', order: 0, postId: 3 }),
    makeDoc('pages/same-high-id', { title: 'Same', order: 5, postId: 20 }),
    makeDoc('pages/same-low-id-b', { title: 'same', order: 5, postId: 10 }),
    makeDoc('pages/same-low-id-a', { title: 'Same', order: 5, postId: 10 }),
    makeDoc('pages/first', { title: 'Zeta', order: -1, postId: 99 }),
  ];
  const sortedKeys = [...unordered].sort(compareSiblings).map((d) => d.key);
  assert.deepEqual(sortedKeys, [
    'pages/first',
    'pages/alpha',
    'pages/beta',
    'pages/gamma',
    'pages/same-low-id-a',
    'pages/same-low-id-b',
    'pages/same-high-id',
  ]);

  const docs = [
    makeDoc('pages/a', { title: 'A', parentKey: null }),
    makeDoc('pages/b', { title: 'B', parentKey: 'pages/a' }),
    makeDoc('pages/c', { title: 'C', parentKey: 'pages/b' }),
    makeDoc('pages/other', { title: 'Other', parentKey: null }),
  ];
  const byKey = new Map(docs.map((d) => [d.key, d]));

  assert.equal(validateParent(byKey, 'pages/c', null), null);
  assert.equal(validateParent(byKey, 'pages/other', 'pages/c'), null);
  assert.equal(validateParent(byKey, 'pages/a', 'pages/a')?.code, 'CYCLE');
  assert.equal(validateParent(byKey, 'pages/a', 'pages/b')?.code, 'CYCLE');
  assert.equal(validateParent(byKey, 'pages/a', 'pages/c')?.code, 'CYCLE');
  assert.equal(validateParent(byKey, 'pages/a', 'pages/missing')?.code, 'INVALID_MOVE');
});

test('planReorder reuses equal orders when titles fit, shifts the shorter contiguous run on crowded insertions, handles keyboard positions and no-ops, and rejects invalid/cycle moves', () => {
  // Equal-order reuse when title ordering already puts mover in sequence
  const reuseDocs = [
    makeDoc('pages/alpha', { title: 'Alpha', order: 0 }),
    makeDoc('pages/charlie', { title: 'Charlie', order: 0 }),
    makeDoc('pages/beta', { title: 'Beta', order: 5 }),
  ];
  const reusePlan = planReorder(reuseDocs, { key: 'pages/beta', position: 'before', targetKey: 'pages/charlie' });
  assert.deepEqual(
    reusePlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [{ key: 'pages/beta', metadata: { order: 0 } }],
  );

  // Crowded insertion (forward shift is shorter than backward shift)
  const forwardDocs = [
    makeDoc('pages/a1', { title: 'A1', order: 0 }),
    makeDoc('pages/a2', { title: 'A2', order: 0 }),
    makeDoc('pages/a3', { title: 'A3', order: 0 }),
    makeDoc('pages/charlie', { title: 'Charlie', order: 0 }),
    makeDoc('pages/gap', { title: 'Gap', order: 10 }),
    makeDoc('pages/zebra', { title: 'Zebra', order: 5 }),
  ];
  const forwardPlan = planReorder(forwardDocs, { key: 'pages/zebra', position: 'after', targetKey: 'pages/a3' });
  assert.deepEqual(
    forwardPlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [
      { key: 'pages/zebra', metadata: { order: 0 } },
      { key: 'pages/charlie', metadata: { order: 1 } },
    ],
  );
  const afterForward = applyPlannedChanges(forwardDocs, forwardPlan.changes).sort(compareSiblings).map((d) => d.key);
  assert.deepEqual(afterForward, [
    'pages/a1',
    'pages/a2',
    'pages/a3',
    'pages/zebra',
    'pages/charlie',
    'pages/gap',
  ]);

  // Crowded insertion (backward shift is shorter than forward shift)
  const backwardDocs = [
    makeDoc('pages/alpha', { title: 'Alpha', order: 0 }),
    makeDoc('pages/b1', { title: 'B1', order: 0 }),
    makeDoc('pages/b2', { title: 'B2', order: 0 }),
    makeDoc('pages/b3', { title: 'B3', order: 0 }),
    makeDoc('pages/zebra', { title: 'Zebra', order: 5 }),
  ];
  const backwardPlan = planReorder(backwardDocs, { key: 'pages/zebra', position: 'after', targetKey: 'pages/alpha' });
  assert.deepEqual(
    backwardPlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [
      { key: 'pages/zebra', metadata: { order: -1 } },
      { key: 'pages/alpha', metadata: { order: -1 } },
    ],
  );
  const afterBackward = applyPlannedChanges(backwardDocs, backwardPlan.changes).sort(compareSiblings).map((d) => d.key);
  assert.deepEqual(afterBackward, [
    'pages/alpha',
    'pages/zebra',
    'pages/b1',
    'pages/b2',
    'pages/b3',
  ]);

  // Keyboard sibling positions (targetKey: null) and boundary no-ops
  const kbDocs = [
    makeDoc('pages/one', { title: 'One', order: 10 }),
    makeDoc('pages/two', { title: 'Two', order: 20 }),
    makeDoc('pages/three', { title: 'Three', order: 30 }),
  ];
  assert.deepEqual(planReorder(kbDocs, { key: 'pages/one', position: 'top', targetKey: null }), { changes: [] });
  assert.deepEqual(planReorder(kbDocs, { key: 'pages/one', position: 'up', targetKey: null }), { changes: [] });
  assert.deepEqual(planReorder(kbDocs, { key: 'pages/three', position: 'down', targetKey: null }), { changes: [] });
  assert.deepEqual(planReorder(kbDocs, { key: 'pages/three', position: 'bottom', targetKey: null }), { changes: [] });

  for (const [key, position, expectedOrder] of [
    ['pages/three', 'top', ['pages/three', 'pages/one', 'pages/two']],
    ['pages/three', 'up', ['pages/one', 'pages/three', 'pages/two']],
    ['pages/one', 'down', ['pages/two', 'pages/one', 'pages/three']],
    ['pages/one', 'bottom', ['pages/two', 'pages/three', 'pages/one']],
  ]) {
    const plan = planReorder(kbDocs, { key, position, targetKey: null });
    const nextOrder = applyPlannedChanges(kbDocs, plan.changes).sort(compareSiblings).map((d) => d.key);
    assert.deepEqual(nextOrder, expectedOrder, `keyboard ${position} on ${key}`);
  }
  assert.equal(
    planReorder(kbDocs, { key: 'pages/two', position: 'up', targetKey: 'pages/one' }).code,
    'INVALID_MOVE',
  );

  // Equal-title / case-only sibling insertion must use distinct numeric orders (never share via postId tie-break)
  const caseAfterDocs = [
    makeDoc('pages/intro-a', { title: 'Intro', order: 0, postId: 1 }),
    makeDoc('pages/other', { title: 'Zeta', order: 1, postId: 3 }),
    makeDoc('pages/intro-b', { title: 'intro', order: 5, postId: 2 }),
  ];
  const caseAfterPlan = planReorder(caseAfterDocs, { key: 'pages/intro-b', position: 'after', targetKey: 'pages/intro-a' });
  assert.deepEqual(
    caseAfterPlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [{ key: 'pages/intro-b', metadata: { order: 1 } }],
  );
  const swappedAfter = applyPlannedChanges(caseAfterDocs, caseAfterPlan.changes)
    .map((d) => ({ ...d, postId: d.postId === 1 ? 999 : d.postId === 2 ? 1 : d.postId }))
    .sort(compareSiblings)
    .map((d) => d.key);
  assert.deepEqual(swappedAfter, ['pages/intro-a', 'pages/intro-b', 'pages/other']);

  const caseBeforeDocs = [
    makeDoc('pages/intro-a', { title: 'Intro', order: 5, postId: 1 }),
    makeDoc('pages/intro-b', { title: 'intro', order: 0, postId: 2 }),
  ];
  const caseBeforePlan = planReorder(caseBeforeDocs, { key: 'pages/intro-a', position: 'before', targetKey: 'pages/intro-b' });
  assert.deepEqual(
    caseBeforePlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [{ key: 'pages/intro-a', metadata: { order: -1 } }],
  );
  const swappedBefore = applyPlannedChanges(caseBeforeDocs, caseBeforePlan.changes)
    .map((d) => ({ ...d, postId: d.postId === 1 ? 999 : 1 }))
    .sort(compareSiblings)
    .map((d) => d.key);
  assert.deepEqual(swappedBefore, ['pages/intro-a', 'pages/intro-b']);

  // Drop inside childless parent sets parent without altering order; drop before/after root removes parent when inferred is null, or writes parent: null when overriding inferred parent
  const treeDocs = [
    makeDoc('pages/parent', { title: 'Parent', order: 10 }),
    makeDoc('pages/child', { title: 'Child', order: 20 }),
    makeDoc('pages/grandchild', { title: 'Grandchild', order: 30, parentKey: 'pages/child' }),
  ];
  const reparentPlan = planReorder(treeDocs, { key: 'pages/child', position: 'inside', targetKey: 'pages/parent' });
  assert.deepEqual(
    reparentPlan.changes.map((c) => ({ key: c.doc.key, metadata: c.metadata })),
    [{ key: 'pages/child', metadata: { parent: 'parent' } }],
  );
  const movedOutPlan = planReorder(treeDocs, { key: 'pages/grandchild', position: 'after', targetKey: 'pages/parent' });
  const movedOutEntry = movedOutPlan.changes.find((c) => c.doc.key === 'pages/grandchild');
  assert.equal(Object.hasOwn(movedOutEntry?.metadata ?? {}, 'parent'), true);
  assert.equal(movedOutEntry?.metadata.parent, undefined, 'moving back to null directory-inferred parent removes parent key');

  const withHomeDocs = [
    makeDoc('pages/index', { title: 'Home', order: 0 }),
    ...treeDocs,
  ];
  const movedOutWithHome = planReorder(withHomeDocs, { key: 'pages/grandchild', position: 'after', targetKey: 'pages/parent' });
  const movedOutWithHomeEntry = movedOutWithHome.changes.find((c) => c.doc.key === 'pages/grandchild');
  assert.equal(movedOutWithHomeEntry?.metadata.parent, null, 'moving to root when pages/index exists writes explicit parent: null');

  // Invalid moves and cycles
  assert.equal(planReorder(treeDocs, { key: 'pages/missing', position: 'top', targetKey: null }).code, 'INVALID_MOVE');
  assert.equal(planReorder(treeDocs, { key: 'pages/child', position: 'before', targetKey: 'pages/missing' }).code, 'INVALID_MOVE');
  assert.equal(planReorder(treeDocs, { key: 'pages/child', position: 'sideways', targetKey: null }).code, 'INVALID_MOVE');
  assert.equal(planReorder(treeDocs, { key: 'pages/child', position: 'inside', targetKey: 'pages/child' }).code, 'CYCLE');
  assert.equal(planReorder(treeDocs, { key: 'pages/child', position: 'inside', targetKey: 'pages/grandchild' }).code, 'CYCLE');
});

test('DocumentStore.reorder() writes minimal byte-preserving diffs, moves under childless parent, preserves untouched siblings, and persists parent: null across restart', async () => {
  await withTempProject(async (_dir, cfg) => {
    const pagesDir = path.join(cfg.paths.docs, 'pages');
    const guidesDir = path.join(pagesDir, 'guides');
    const postsDir = path.join(cfg.paths.docs, 'posts');
    mkdirSync(guidesDir, { recursive: true });
    mkdirSync(postsDir, { recursive: true });

    const installationOriginal = [
      '\uFEFF---',
      'owner: docs-team # keep comment',
      'title: Installation',
      'order: 20',
      'parent: null',
      '---',
      'Body text.',
      '',
    ].join('\r\n');
    const faqOriginal = [
      '---',
      '# untouched comment',
      'title: FAQ',
      'order: 30',
      'parent: null',
      '---',
      'Untouched body.',
      '',
    ].join('\n');
    const gettingStartedOriginal = '---\ntitle: Getting Started\norder: 10\nparent: null\n---\nStart here.\n';

    const installationPath = path.join(pagesDir, 'installation.md');
    const faqPath = path.join(pagesDir, 'faq.md');
    const gettingStartedPath = path.join(pagesDir, 'getting-started.md');
    const setupPath = path.join(guidesDir, 'setup.md');
    const advancedPath = path.join(guidesDir, 'advanced.md');

    writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\norder: 0\n---\nHome.\n', 'utf8');
    writeFileSync(gettingStartedPath, gettingStartedOriginal, 'utf8');
    writeFileSync(installationPath, installationOriginal, 'utf8');
    writeFileSync(faqPath, faqOriginal, 'utf8');
    writeFileSync(path.join(guidesDir, 'index.md'), '---\ntitle: Guides\norder: 40\nparent: null\n---\nGuides.\n', 'utf8');
    writeFileSync(setupPath, '---\ntitle: Setup\norder: 0\n---\nSetup body.\n', 'utf8');
    writeFileSync(advancedPath, '---\ntitle: Advanced\norder: 10\n---\nAdvanced body.\n', 'utf8');
    writeFileSync(path.join(postsDir, 'news.md'), '---\ntitle: News\n---\nNews body.\n', 'utf8');

    const faqStatBefore = statSync(faqPath);
    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // Move 1: drag Installation under childless Getting Started
    const move1 = await store.reorder({
      key: 'pages/installation',
      baseHash: store.byKey.get('pages/installation').baseHash,
      type: 'page',
      position: 'inside',
      targetKey: 'pages/getting-started',
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(move1.status, 'ok');
    assert.deepEqual(move1.changedKeys, ['pages/installation']);
    assert.deepEqual(move1.changedDocuments.map((d) => d.key), ['pages/installation']);

    const installAfter = readFileSync(installationPath, 'utf8');
    assert.ok(installAfter.startsWith('\uFEFF---\r\n'));
    assert.ok(installAfter.includes('owner: docs-team # keep comment\r\n'));
    assert.ok(installAfter.includes('parent: getting-started\r\n'));
    assert.ok(installAfter.endsWith('---\r\nBody text.\r\n'));
    assert.equal(store.byKey.get('pages/installation').route, '/installation/');
    assert.equal(store.byKey.get('pages/installation').relPath, 'pages/installation.md');

    // Untouched siblings remain byte-identical and faq.md keeps identical inode & mtime
    assert.equal(readFileSync(gettingStartedPath, 'utf8'), gettingStartedOriginal);
    assert.equal(readFileSync(faqPath, 'utf8'), faqOriginal);
    const faqStatAfter = statSync(faqPath);
    assert.equal(faqStatAfter.ino, faqStatBefore.ino);
    assert.equal(faqStatAfter.mtimeMs, faqStatBefore.mtimeMs);

    // Move 2: keyboard move order-only on folder-inferred child changes order 10 -> 0, removing default order: and omitting parent:
    const move2 = await store.reorder({
      key: 'pages/guides/advanced',
      baseHash: store.byKey.get('pages/guides/advanced').baseHash,
      type: 'page',
      position: 'top',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(move2.status, 'ok');
    assert.deepEqual(move2.changedKeys, ['pages/guides/advanced']);
    assert.deepEqual(move2.changedDocuments.map((d) => d.key), ['pages/guides/advanced']);
    const advancedAfter = readFileSync(advancedPath, 'utf8');
    assert.doesNotMatch(advancedAfter, /^parent:/m);
    assert.doesNotMatch(advancedAfter, /^order:/m, 'returning order to default 0 must remove order key from frontmatter');
    assert.equal(store.byKey.get('pages/guides/advanced').metadata.order, 0);
    assert.ok(
      compareSiblings(store.byKey.get('pages/guides/advanced'), store.byKey.get('pages/guides/setup')) < 0,
      'Advanced must sort before Setup after keyboard top move',
    );

    // Move 3: drag folder-inferred Setup to top level -> writes explicit parent: null; dragging back under guides/index removes parent:
    const move3 = await store.reorder({
      key: 'pages/guides/setup',
      baseHash: store.byKey.get('pages/guides/setup').baseHash,
      type: 'page',
      position: 'after',
      targetKey: 'pages/getting-started',
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(move3.status, 'ok');
    const setupAfter = readFileSync(setupPath, 'utf8');
    assert.match(setupAfter, /^parent:\s*null$/m);
    assert.ok(setupAfter.endsWith('Setup body.\n'));
    assert.equal(store.byKey.get('pages/guides/setup').route, '/guides/setup/');

    // Verify dragging back under its directory-inferred parent removes parent:, then restore promoted state for restart check
    const moveBack = await store.reorder({
      key: 'pages/guides/setup',
      baseHash: store.byKey.get('pages/guides/setup').baseHash,
      type: 'page',
      position: 'inside',
      targetKey: 'pages/guides/index',
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(moveBack.status, 'ok');
    assert.doesNotMatch(readFileSync(setupPath, 'utf8'), /^parent:/m, 'reparenting back to directory-inferred parent must omit parent key');

    const moveBackOut = await store.reorder({
      key: 'pages/guides/setup',
      baseHash: store.byKey.get('pages/guides/setup').baseHash,
      type: 'page',
      position: 'after',
      targetKey: 'pages/getting-started',
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(moveBackOut.status, 'ok');
    assert.match(readFileSync(setupPath, 'utf8'), /^parent:\s*null$/m);

    // Restart check: fresh DocumentStore and fresh scanProjectDocuments preserve parent: null and reparented child
    const restarted = new DocumentStore({ config: cfg });
    restarted.initialize();
    assert.equal(restarted.byKey.get('pages/guides/setup').parentKey, null);
    assert.equal(restarted.byKey.get('pages/installation').parentKey, 'pages/getting-started');
    assert.equal(restarted.byKey.get('pages/guides/advanced').parentKey, 'pages/guides/index');

    const rescanned = content.scanProjectDocuments(cfg, content, { includeDrafts: true });
    assert.equal(rescanned.byKey.get('pages/guides/setup').parentKey, null);
    assert.equal(rescanned.byKey.get('pages/installation').parentKey, 'pages/getting-started');
  });
});

test('DocumentStore.reorder() rejects invalid types, cycles, stale key sets/hashes, missing pages, and diagnostics in the target type without writing', async () => {
  await withTempProject(async (_dir, cfg) => {
    const pagesDir = path.join(cfg.paths.docs, 'pages');
    const postsDir = path.join(cfg.paths.docs, 'posts');
    mkdirSync(postsDir, { recursive: true });

    const parentPath = path.join(pagesDir, 'parent.md');
    const childPath = path.join(pagesDir, 'child.md');
    const otherPath = path.join(pagesDir, 'other.md');
    const parentOrig = '---\ntitle: Parent\norder: 10\nparent: null\n---\nParent.\n';
    const childOrig = '---\ntitle: Child\norder: 20\nparent: parent\n---\nChild.\n';
    const otherOrig = '---\ntitle: Other\norder: 30\nparent: null\n---\nOther.\n';
    writeFileSync(parentPath, parentOrig, 'utf8');
    writeFileSync(childPath, childOrig, 'utf8');
    writeFileSync(otherPath, otherOrig, 'utf8');
    writeFileSync(path.join(postsDir, 'news.md'), '---\ntitle: News\n---\nNews.\n', 'utf8');

    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // Non-hierarchical type, cross-type target, and non-object known
    assert.deepEqual(
      await store.reorder({
        key: 'posts/news',
        baseHash: store.byKey.get('posts/news').baseHash,
        type: 'post',
        position: 'top',
        targetKey: null,
        known: snapshotKnown(store, 'post'),
      }).then((r) => ({ status: r.status, code: r.code })),
      { status: 'invalid', code: 'INVALID_MOVE' },
    );
    assert.deepEqual(
      await store.reorder({
        key: 'pages/other',
        baseHash: store.byKey.get('pages/other').baseHash,
        type: 'page',
        position: 'after',
        targetKey: 'posts/news',
        known: snapshotKnown(store, 'page'),
      }).then((r) => ({ status: r.status, code: r.code })),
      { status: 'invalid', code: 'INVALID_MOVE' },
    );
    assert.deepEqual(
      await store.reorder({
        key: 'pages/other',
        baseHash: store.byKey.get('pages/other').baseHash,
        type: 'page',
        position: 'top',
        targetKey: null,
        known: null,
      }).then((r) => ({ status: r.status, code: r.code })),
      { status: 'invalid', code: 'INVALID_MOVE' },
    );

    // Circular moves (inside and before descendant)
    for (const position of ['inside', 'before']) {
      const cycleRes = await store.reorder({
        key: 'pages/parent',
        baseHash: store.byKey.get('pages/parent').baseHash,
        type: 'page',
        position,
        targetKey: 'pages/child',
        known: snapshotKnown(store, 'page'),
      });
      assert.equal(cycleRes.status, 'invalid');
      assert.equal(cycleRes.code, 'CYCLE');
    }

    // Stale known hash (external edit on another page)
    const knownBeforeEdit = snapshotKnown(store, 'page');
    const otherEdited = otherOrig.replace('Other.', 'Agent edit.');
    writeFileSync(otherPath, otherEdited, 'utf8');
    const staleHashRes = await store.reorder({
      key: 'pages/parent',
      baseHash: store.byKey.get('pages/parent').baseHash,
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: knownBeforeEdit,
    });
    assert.equal(staleHashRes.status, 'conflict');
    assert.equal(staleHashRes.code, 'STALE_LIST');
    assert.equal(readFileSync(otherPath, 'utf8'), otherEdited);
    assert.equal(readFileSync(parentPath, 'utf8'), parentOrig);

    // Reset other.md and sync store; test added page (stale length)
    writeFileSync(otherPath, otherOrig, 'utf8');
    store.rescan();
    const knownBeforeAdd = snapshotKnown(store, 'page');
    const extraPath = path.join(pagesDir, 'extra.md');
    writeFileSync(extraPath, '---\ntitle: Extra\n---\nExtra.\n', 'utf8');
    const staleAddRes = await store.reorder({
      key: 'pages/parent',
      baseHash: store.byKey.get('pages/parent').baseHash,
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: knownBeforeAdd,
    });
    assert.equal(staleAddRes.status, 'conflict');
    assert.equal(staleAddRes.code, 'STALE_LIST');

    // Deleted page (stale known): deleting mover or target returns DOCUMENT_MISSING; unrelated deletion returns STALE_LIST
    store.rescan();
    const knownBeforeDelete = snapshotKnown(store, 'page');
    rmSync(extraPath);
    const missingMoverStale = await store.reorder({
      key: 'pages/extra',
      baseHash: knownBeforeDelete['pages/extra'],
      type: 'page',
      position: 'top',
      targetKey: null,
      known: knownBeforeDelete,
    });
    assert.equal(missingMoverStale.status, 'missing');
    assert.equal(missingMoverStale.code, 'DOCUMENT_MISSING');

    const missingTargetStale = await store.reorder({
      key: 'pages/parent',
      baseHash: knownBeforeDelete['pages/parent'],
      type: 'page',
      position: 'after',
      targetKey: 'pages/extra',
      known: knownBeforeDelete,
    });
    assert.equal(missingTargetStale.status, 'missing');
    assert.equal(missingTargetStale.code, 'DOCUMENT_MISSING');

    const staleDelRes = await store.reorder({
      key: 'pages/parent',
      baseHash: store.byKey.get('pages/parent').baseHash,
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: knownBeforeDelete,
    });
    assert.equal(staleDelRes.status, 'conflict');
    assert.equal(staleDelRes.code, 'STALE_LIST');

    // Stale baseHash with up-to-date known
    store.rescan();
    const staleBaseRes = await store.reorder({
      key: 'pages/parent',
      baseHash: '0'.repeat(64),
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(staleBaseRes.status, 'conflict');
    assert.equal(staleBaseRes.code, 'STALE_LIST');

    // Missing selected key / targetKey even when known matches current disk docs
    const missingKeyRes = await store.reorder({
      key: 'pages/gone',
      baseHash: '0'.repeat(64),
      type: 'page',
      position: 'top',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(missingKeyRes.status, 'missing');
    assert.equal(missingKeyRes.code, 'DOCUMENT_MISSING');

    const missingTargetRes = await store.reorder({
      key: 'pages/parent',
      baseHash: store.byKey.get('pages/parent').baseHash,
      type: 'page',
      position: 'after',
      targetKey: 'pages/gone',
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(missingTargetRes.status, 'missing');
    assert.equal(missingTargetRes.code, 'DOCUMENT_MISSING');

    // Unrelated type diagnostic in posts/ MUST NOT block reordering pages/
    const brokenPostPath = path.join(postsDir, 'broken.md');
    writeFileSync(brokenPostPath, '---\ntitle: Broken\norder: not-an-int\n---\nBad.\n', 'utf8');
    const unrelatedOk = await store.reorder({
      key: 'pages/other',
      baseHash: store.byKey.get('pages/other').baseHash,
      type: 'page',
      position: 'top',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(unrelatedOk.status, 'ok');
    rmSync(brokenPostPath);

    // Warning-only diagnostics in pages/ MUST NOT block reordering
    store.rescan = (opts) => {
      const result = DocumentStore.prototype.rescan.call(store, opts);
      return {
        ...result,
        diagnostics: [
          ...(result.diagnostics ?? []),
          { severity: 'warning', relativeFile: 'pages/other.md', message: 'Non-blocking warning' },
        ],
      };
    };
    const warnOk = await store.reorder({
      key: 'pages/other',
      baseHash: store.byKey.get('pages/other').baseHash,
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    delete store.rescan;
    assert.equal(warnOk.status, 'ok');

    // Diagnostic in pages/ MUST block reordering pages/ with zero disk writes
    const parentAfterOk = readFileSync(parentPath, 'utf8');
    const otherAfterOk = readFileSync(otherPath, 'utf8');
    writeFileSync(path.join(pagesDir, 'broken.md'), '---\ntitle: Broken\norder: not-an-int\n---\nBad.\n', 'utf8');
    const blockedRes = await store.reorder({
      key: 'pages/parent',
      baseHash: store.byKey.get('pages/parent').baseHash,
      type: 'page',
      position: 'bottom',
      targetKey: null,
      known: snapshotKnown(store, 'page'),
    });
    assert.equal(blockedRes.status, 'invalid');
    assert.equal(blockedRes.code, 'INVALID_DOCUMENT');
    assert.equal(readFileSync(parentPath, 'utf8'), parentAfterOk);
    assert.equal(readFileSync(otherPath, 'utf8'), otherAfterOk);
  });
});

test('commitReorder() rolls back earlier writes on failure while skipping files modified externally', async () => {
  await withTempProject((_dir, cfg) => {
    const pagesDir = path.join(cfg.paths.docs, 'pages');
    const firstPath = path.join(pagesDir, 'first.md');
    const secondPath = path.join(pagesDir, 'second.md');
    const firstOrig = Buffer.from('---\ntitle: First\norder: 1\n---\nFirst.\n', 'utf8');
    const secondOrig = Buffer.from('---\ntitle: Second\norder: 2\n---\nSecond.\n', 'utf8');
    const firstNext = Buffer.from('---\ntitle: First\norder: 10\n---\nFirst.\n', 'utf8');
    const secondNext = Buffer.from('---\ntitle: Second\norder: 20\n---\nSecond.\n', 'utf8');

    const makeWrites = () => [
      { doc: { absPath: firstPath, relPath: 'pages/first.md', baseHash: sha256Hex(firstOrig), buffer: firstOrig }, buffer: firstNext },
      { doc: { absPath: secondPath, relPath: 'pages/second.md', baseHash: sha256Hex(secondOrig), buffer: secondOrig }, buffer: secondNext },
    ];

    // Case A: second write throws -> first file restored to original bytes, second untouched
    writeFileSync(firstPath, firstOrig);
    writeFileSync(secondPath, secondOrig);
    let callCount = 0;
    const failureA = commitReorder(pagesDir, makeWrites(), (absPath, buf) => {
      callCount += 1;
      if (callCount === 1) {
        writeFileAtomic(absPath, buf);
        return;
      }
      throw new Error('simulated write error');
    });
    assert.equal(failureA?.status, 'error');
    assert.equal(failureA?.code, 'WRITE_FAILED');
    assert.deepEqual(readFileSync(firstPath), firstOrig);
    assert.deepEqual(readFileSync(secondPath), secondOrig);

    // Case B: external edit hits file #1 before rollback -> rollback skips file #1 and preserves external bytes
    writeFileSync(firstPath, firstOrig);
    writeFileSync(secondPath, secondOrig);
    callCount = 0;
    const externalFirst = Buffer.from('EXTERNAL_AGENT_BYTES', 'utf8');
    const failureB = commitReorder(pagesDir, makeWrites(), (absPath, buf) => {
      callCount += 1;
      if (callCount === 1) {
        writeFileAtomic(absPath, buf);
        writeFileSync(firstPath, externalFirst);
        return;
      }
      throw new Error('simulated write error');
    });
    assert.equal(failureB?.status, 'error');
    assert.equal(failureB?.code, 'WRITE_FAILED');
    assert.deepEqual(readFileSync(firstPath), externalFirst);
    assert.deepEqual(readFileSync(secondPath), secondOrig);

    // Case C: external edit hits file #2 mid-batch before its pre-write verify -> STALE_LIST and file #1 rolled back
    writeFileSync(firstPath, firstOrig);
    writeFileSync(secondPath, secondOrig);
    callCount = 0;
    const externalSecond = Buffer.from('---\ntitle: Second External\norder: 99\n---\nExternal.\n', 'utf8');
    const failureC = commitReorder(pagesDir, makeWrites(), (absPath, buf) => {
      callCount += 1;
      if (callCount === 1) {
        writeFileAtomic(absPath, buf);
        writeFileSync(secondPath, externalSecond);
      }
    });
    assert.equal(failureC?.status, 'conflict');
    assert.equal(failureC?.code, 'STALE_LIST');
    assert.deepEqual(readFileSync(firstPath), firstOrig);
    assert.deepEqual(readFileSync(secondPath), externalSecond);
  });
});

test('DocumentStore.save() rejects parent cycles including folder-inferred descendants on update, create, and move', async () => {
  await withTempProject(async (_dir, cfg) => {
    const pagesDir = path.join(cfg.paths.docs, 'pages');
    const guidesDir = path.join(pagesDir, 'guides');
    const subDir = path.join(pagesDir, 'sub');
    mkdirSync(guidesDir, { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const guidesIndexPath = path.join(guidesDir, 'index.md');
    const otherPath = path.join(pagesDir, 'other.md');
    const subIndexPath = path.join(subDir, 'index.md');
    const guidesIndexOrig = '---\ntitle: Guides\n---\nGuides.\n';
    const otherOrig = '---\ntitle: Other\n---\nOther.\n';

    writeFileSync(guidesIndexPath, guidesIndexOrig, 'utf8');
    writeFileSync(path.join(guidesDir, 'setup.md'), '---\ntitle: Setup\n---\nSetup.\n', 'utf8');
    writeFileSync(otherPath, otherOrig, 'utf8');
    writeFileSync(path.join(subDir, 'leaf.md'), '---\ntitle: Leaf\n---\nLeaf.\n', 'utf8');

    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // Update cycle via folder-inferred descendant
    const updateCycle = await store.save({
      key: 'pages/guides/index',
      baseHash: store.byKey.get('pages/guides/index').baseHash,
      metadata: { title: 'Guides', status: 'publish', order: 0, parent: 'guides/setup' },
      postContent: '<!-- wp:paragraph --><p>Guides.</p><!-- /wp:paragraph -->',
    });
    assert.equal(updateCycle.status, 'invalid');
    assert.equal(updateCycle.code, 'CYCLE');
    assert.equal(readFileSync(guidesIndexPath, 'utf8'), guidesIndexOrig);

    // Update self-parent cycle
    const selfCycle = await store.save({
      key: 'pages/other',
      baseHash: store.byKey.get('pages/other').baseHash,
      metadata: { title: 'Other', status: 'publish', order: 0, parent: 'other' },
      postContent: '<!-- wp:paragraph --><p>Other.</p><!-- /wp:paragraph -->',
    });
    assert.equal(selfCycle.status, 'invalid');
    assert.equal(selfCycle.code, 'CYCLE');
    assert.equal(readFileSync(otherPath, 'utf8'), otherOrig);

    // Create sub/index with parent pointing to existing sub/leaf (which would infer sub/index)
    const createCycle = await store.save({
      key: 'pages/sub/index',
      baseHash: null,
      metadata: { title: 'Sub', status: 'publish', order: 0, parent: 'sub/leaf' },
      postContent: '<!-- wp:paragraph --><p>Sub.</p><!-- /wp:paragraph -->',
    });
    assert.equal(createCycle.status, 'invalid');
    assert.equal(createCycle.code, 'CYCLE');
    assert.equal(existsSync(subIndexPath), false);

    // Move other -> sub/index with parent pointing to sub/leaf
    const moveCycle = await store.save({
      key: 'pages/other',
      newKey: 'pages/sub/index',
      baseHash: store.byKey.get('pages/other').baseHash,
      metadata: { title: 'Sub', status: 'publish', order: 0, parent: 'sub/leaf' },
      postContent: '<!-- wp:paragraph --><p>Sub.</p><!-- /wp:paragraph -->',
    });
    assert.equal(moveCycle.status, 'invalid');
    assert.equal(moveCycle.code, 'CYCLE');
    assert.equal(readFileSync(otherPath, 'utf8'), otherOrig);
    assert.equal(existsSync(subIndexPath), false);

    // Rename retaining explicit parent: sub/leaf while omitting parent in save() must reject as CYCLE; explicit parent: null succeeds
    const moverPath = path.join(pagesDir, 'mover.md');
    const moverOrig = '---\ntitle: Mover\nparent: sub/leaf\n---\nMover.\n';
    writeFileSync(moverPath, moverOrig, 'utf8');
    store.rescan();

    const retainedCycle = await store.save({
      key: 'pages/mover',
      newKey: 'pages/sub/index',
      baseHash: store.byKey.get('pages/mover').baseHash,
      metadata: { title: 'Sub', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph --><p>Sub.</p><!-- /wp:paragraph -->',
    });
    assert.equal(retainedCycle.status, 'invalid');
    assert.equal(retainedCycle.code, 'CYCLE');
    assert.equal(readFileSync(moverPath, 'utf8'), moverOrig);
    assert.equal(existsSync(subIndexPath), false);

    const clearedRename = await store.save({
      key: 'pages/mover',
      newKey: 'pages/sub/index',
      baseHash: store.byKey.get('pages/mover').baseHash,
      metadata: { title: 'Sub', status: 'publish', order: 0, parent: null },
      postContent: '<!-- wp:paragraph --><p>Sub.</p><!-- /wp:paragraph -->',
    });
    assert.equal(clearedRename.status, 'ok');
    assert.equal(existsSync(moverPath), false);
    assert.doesNotMatch(readFileSync(subIndexPath, 'utf8'), /^parent:/m, 'clearing parent to match null inferred parent omits parent key');
    assert.equal(store.byKey.get('pages/sub/index').parentKey, null);
  });
});
