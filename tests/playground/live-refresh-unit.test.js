import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../../src/config/index.js';
import {
  DocumentStore,
  projectDocumentForBridge,
  projectPostContentMediaUrls,
  rewriteSrcsetUrls,
  sha256Hex,
  writeFileAtomic,
} from '../../src/playground/documents.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withTempProject(fn, configOverrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-docstore-'));
  const cfg = validateConfig({ version: 1, siteTitle: 'Live Test', ...configOverrides }, { projectRoot: dir });
  mkdirSync(path.join(cfg.paths.docs, 'pages'), { recursive: true });
  return Promise.resolve()
    .then(() => fn(dir, cfg))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('Cut 6: writeFileAtomic replaces known file preserving permissions and refuses overwrite in exclusive mode', async () => {
  await withTempProject((dir) => {
    const target = path.join(dir, 'sample.md');
    writeFileSync(target, 'v1', { mode: 0o640 });
    chmodSync(target, 0o640);

    // Replace known file preserves mode and leaves zero temp files
    writeFileAtomic(target, Buffer.from('v2'), { exclusive: false });
    assert.equal(readFileSync(target, 'utf8'), 'v2');
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.gutendocs-tmp-')), []);

    // Exclusive create refuses to overwrite existing file (EEXIST) and cleans temp
    assert.throws(() => writeFileAtomic(target, Buffer.from('clobber'), { exclusive: true }), { code: 'EEXIST' });
    assert.equal(readFileSync(target, 'utf8'), 'v2');
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.gutendocs-tmp-')), []);

    // Exclusive create succeeds on fresh path
    const fresh = path.join(dir, 'fresh.md');
    writeFileAtomic(fresh, Buffer.from('created'), { exclusive: true, mode: 0o600 });
    assert.equal(readFileSync(fresh, 'utf8'), 'created');
    assert.equal(statSync(fresh).mode & 0o777, 0o600);
  });
});

test('Cut 2: failed create never clobbers agent file; conflict reply carries current disk document; moves keep no-clobber without move-journal', async () => {
  await withTempProject(async (dir, cfg) => {
    const indexPath = path.join(cfg.paths.docs, 'pages', 'index.md');
    writeFileSync(indexPath, '---\ntitle: Home\n---\n\nInitial.\n');
    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // 1. Agent creates a new file on disk -> editor create at same key fails cleanly without overwriting
    const agentFile = path.join(cfg.paths.docs, 'pages', 'agent-page.md');
    writeFileSync(agentFile, '---\ntitle: Agent Page\n---\n\nAgent content.\n');
    const createRes = await store.save({
      key: 'pages/agent-page',
      baseHash: null,
      metadata: { title: 'Human Page' },
      postContent: '<!-- wp:paragraph --><p>Human</p><!-- /wp:paragraph -->',
    });
    assert.equal(createRes.status, 'conflict');
    assert.match(readFileSync(agentFile, 'utf8'), /Agent content\./);

    // 2. Concurrent external edit at save boundary returns conflict WITH current disk document & ancestors
    const origHash = store.byKey.get('pages/index').baseHash;
    writeFileSync(indexPath, '---\ntitle: Agent Home\n---\n\nAgent edited externally.\n');
    const conflictRes = await store.save({
      key: 'pages/index',
      baseHash: origHash,
      metadata: { title: 'Home' },
      postContent: '<!-- wp:paragraph --><p>Stale human save</p><!-- /wp:paragraph -->',
    });
    assert.equal(conflictRes.status, 'conflict');
    assert.equal(conflictRes.document?.metadata?.title, 'Agent Home');
    assert.ok(Array.isArray(conflictRes.ancestors));
    assert.match(readFileSync(indexPath, 'utf8'), /Agent edited externally\./);

    // 3. Move writes destination exclusively (no-clobber), rejects existing destination, and leaves no move-journal.json
    const srcPath = path.join(cfg.paths.docs, 'pages', 'old-name.md');
    const occupiedPath = path.join(cfg.paths.docs, 'pages', 'occupied.md');
    writeFileSync(srcPath, '---\ntitle: Old Name\n---\n\nMove body.\n');
    writeFileSync(occupiedPath, '---\ntitle: Occupied\n---\n\nAgent destination.\n');
    store.rescan();
    const clobberRes = await store.save({
      key: 'pages/old-name',
      newKey: 'pages/occupied',
      baseHash: store.byKey.get('pages/old-name').baseHash,
      metadata: { title: 'Old Name' },
      postContent: '<!-- wp:paragraph --><p>Move body.</p><!-- /wp:paragraph -->',
    });
    assert.equal(clobberRes.status, 'conflict', 'move onto existing agent file must fail without clobbering');
    assert.match(readFileSync(occupiedPath, 'utf8'), /Agent destination\./);
    assert.equal(existsSync(srcPath), true);

    const moveRes = await store.save({
      key: 'pages/old-name',
      newKey: 'pages/new-name',
      baseHash: store.byKey.get('pages/old-name').baseHash,
      metadata: { title: 'Old Name' },
      postContent: '<!-- wp:paragraph --><p>Move body.</p><!-- /wp:paragraph -->',
    });
    assert.equal(moveRes.status, 'ok');
    assert.equal(existsSync(srcPath), false);
    assert.equal(existsSync(path.join(cfg.paths.docs, 'pages', 'new-name.md')), true);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'move-journal.json')), false);
  });
});

test('GD-56: DocumentStore.save() omits inferred/default frontmatter on create & edit while keeping overrides and YAML comments', async () => {
  await withTempProject(async (_dir, cfg) => {
    const pagesDir = path.join(cfg.paths.docs, 'pages');
    const guideDir = path.join(pagesDir, 'guide');
    mkdirSync(guideDir, { recursive: true });
    writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\n---\n\nHome.\n');
    writeFileSync(path.join(guideDir, 'index.md'), '---\ntitle: Guide\n---\n\nGuide.\n');

    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // 1. Create matching filename title + default status/order -> zero frontmatter delimiters, folder-derived parent
    const created = await store.save({
      key: 'pages/guide/getting-started',
      baseHash: null,
      metadata: { title: 'Getting Started', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph --><p>Welcome aboard.</p><!-- /wp:paragraph -->',
    });
    assert.equal(created.status, 'ok');
    assert.equal(created.document.parentKey, 'pages/guide/index');
    const createdRaw = readFileSync(path.join(guideDir, 'getting-started.md'), 'utf8');
    assert.equal(createdRaw, 'Welcome aboard.\n');

    // 1b. Create with custom title NOT matching filename writes explicit title; editing existing explicit filename-matching title preserves it
    const customTitleCreate = await store.save({
      key: 'pages/guide/faq',
      baseHash: null,
      metadata: { title: 'Frequently Asked Questions', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph --><p>Answers.</p><!-- /wp:paragraph -->',
    });
    assert.equal(customTitleCreate.status, 'ok');
    const faqRaw = readFileSync(path.join(guideDir, 'faq.md'), 'utf8');
    assert.match(faqRaw, /^title: Frequently Asked Questions$/m);
    assert.doesNotMatch(faqRaw, /^parent:/m);

    const explicitTitlePath = path.join(guideDir, 'explicit-name.md');
    writeFileSync(explicitTitlePath, '---\ntitle: Explicit Name\n---\n\nOld body.\n');
    store.rescan();
    const explicitDoc = store.byKey.get('pages/guide/explicit-name');
    const bodyOnlyEdit = await store.save({
      key: 'pages/guide/explicit-name',
      baseHash: explicitDoc.baseHash,
      metadata: { title: 'Explicit Name', status: 'publish', order: 0 },
      postContent: '<!-- wp:paragraph --><p>New body.</p><!-- /wp:paragraph -->',
    });
    assert.equal(bodyOnlyEdit.status, 'ok');
    assert.equal(readFileSync(explicitTitlePath, 'utf8'), '---\ntitle: Explicit Name\n---\n\nNew body.\n');

    // 2. Non-default status and order write explicit keys without ever emitting parent
    const updated = await store.save({
      key: 'pages/guide/getting-started',
      baseHash: created.currentHash,
      metadata: { title: 'Getting Started', status: 'draft', order: 5 },
      postContent: created.document.postContent,
    });
    assert.equal(updated.status, 'ok');
    const updatedRaw = readFileSync(path.join(guideDir, 'getting-started.md'), 'utf8');
    assert.doesNotMatch(updatedRaw, /^parent:/m);
    assert.match(updatedRaw, /^status:\s*draft$/m);
    assert.match(updatedRaw, /^order:\s*5$/m);

    // 3. Return status/order to defaults -> removes both keys while preserving YAML comment and custom metadata
    const withCommentPath = path.join(guideDir, 'getting-started.md');
    writeFileSync(
      withCommentPath,
      '---\n# keep comment\nauthor: steffi\nstatus: draft\norder: 5\n---\n\nWelcome aboard.\n',
    );
    store.rescan();
    const doc = store.byKey.get('pages/guide/getting-started');
    const reset = await store.save({
      key: 'pages/guide/getting-started',
      baseHash: doc.baseHash,
      metadata: { title: 'Getting Started', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(reset.status, 'ok');
    const resetRaw = readFileSync(withCommentPath, 'utf8');
    assert.match(resetRaw, /# keep comment/);
    assert.match(resetRaw, /author: steffi/);
    assert.doesNotMatch(resetRaw, /^parent:/m);
    assert.doesNotMatch(resetRaw, /^status:/m);
    assert.doesNotMatch(resetRaw, /^order:/m);
  });
});

test('Cut 7: rewriteSrcsetUrls preserves descriptors, irregular whitespace, queries, and data URLs across moves', async () => {
  const input = '  ./assets/pic-1x.png?v=1   1x ,\n  ./assets/pic-2x.png   800w, data:image/png;base64,AAA,BBB 2x  ';
  const out = rewriteSrcsetUrls(input, (url) => (url.startsWith('./') ? `../${url.slice(2)}` : url));
  assert.equal(out, '  ../assets/pic-1x.png?v=1   1x ,\n  ../assets/pic-2x.png   800w, data:image/png;base64,AAA,BBB 2x  ');

  await withTempProject(async (dir, cfg) => {
    mkdirSync(path.join(cfg.paths.docs, 'pages', 'assets'), { recursive: true });
    writeFileSync(path.join(cfg.paths.docs, 'pages', 'assets', 'hero-1x.png'), '1x');
    writeFileSync(path.join(cfg.paths.docs, 'pages', 'assets', 'hero-2x.png'), '2x');
    const mdPath = path.join(cfg.paths.docs, 'pages', 'media.md');
    writeFileSync(
      mdPath,
      '---\ntitle: Media\n---\n\n<figure><img src="./assets/hero-1x.png" srcset="./assets/hero-1x.png?q=1  1x,   ./assets/hero-2x.png  800w" alt="Hero" /></figure>\n',
    );

    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const doc = store.byKey.get('pages/media');
    const projected = store.projectBootstrapDocumentsForEdit().find((d) => d.key === 'pages/media');
    assert.match(projected.postContent, /\/wp-content\/gutendocs-media\/pages\/assets\/hero-1x\.png\?q=1  1x,   \/wp-content\/gutendocs-media\/pages\/assets\/hero-2x\.png  800w/);

    const moved = await store.save({
      key: 'pages/media',
      newKey: 'pages/nested/media',
      baseHash: doc.baseHash,
      metadata: { title: 'Media' },
      postContent: projected.postContent,
    });
    assert.equal(moved.status, 'ok');
    const movedMd = readFileSync(path.join(cfg.paths.docs, 'pages', 'nested', 'media.md'), 'utf8');
    assert.ok(movedMd.includes('srcset="../assets/hero-1x.png?q=1  1x,   ../assets/hero-2x.png  800w"'));

    // Single-page check() parses only the open document (no project-wide rescan) and tracks referenced image changes
    let rescanCalls = 0;
    const origRescan = store.rescan.bind(store);
    store.rescan = (...args) => {
      rescanCalls += 1;
      return origRescan(...args);
    };
    // Body-only in-place save() updates only the saved doc and keeps folder stats warm (zero rescan on save or follow-up reconcile)
    const inPlaceSave = await store.save({
      key: 'pages/nested/media',
      baseHash: moved.currentHash,
      metadata: { title: 'Media' },
      postContent: moved.postContent.replace('alt="Hero"', 'alt="Hero In Place"'),
    });
    assert.equal(inPlaceSave.status, 'ok');
    assert.equal(rescanCalls, 0, 'body-only in-place save must not run a project-wide rescan');
    const postSaveReconcile = await store.reconcile({
      type: 'page',
      known: { 'pages/nested/media': inPlaceSave.currentHash },
    });
    assert.equal(postSaveReconcile.status, 'ok');
    assert.equal(rescanCalls, 0, 'reconcile after in-place save must hit warm folder stats without rescan');

    // Renaming a hierarchical parent's title triggers a rescan and updates descendant titlePattern documentTitle
    writeFileSync(path.join(cfg.paths.docs, 'pages', 'nested', 'index.md'), '---\ntitle: Nested Old\n---\n');
    origRescan();
    assert.equal(store.byKey.get('pages/nested/media').documentTitle, 'Media | Nested Old | Live Test');
    const parentDoc = store.byKey.get('pages/nested/index');
    const parentRename = await store.save({
      key: 'pages/nested/index',
      baseHash: parentDoc.baseHash,
      metadata: { title: 'Nested Renamed' },
      postContent: parentDoc.postContent,
    });
    assert.equal(parentRename.status, 'ok');
    assert.equal(rescanCalls, 1, 'renaming a hierarchical parent title must trigger a rescan');
    assert.equal(store.byKey.get('pages/nested/media').documentTitle, 'Media | Nested Renamed | Live Test');
    rescanCalls = 0;

    const check1 = await store.check({ key: 'pages/nested/media', baseHash: inPlaceSave.currentHash });
    assert.equal(check1.status, 'ok');
    assert.ok(check1.mediaStamp, 'referenced image must produce mediaStamp');
    assert.equal(rescanCalls, 0);

    writeFileSync(path.join(cfg.paths.docs, 'pages', 'assets', 'hero-1x.png'), '1x-updated-bytes');
    const check2 = await store.check({ key: 'pages/nested/media', baseHash: inPlaceSave.currentHash });
    assert.notEqual(check2.mediaStamp, check1.mediaStamp, 'replaced image must change mediaStamp');

    writeFileSync(
      path.join(cfg.paths.docs, 'pages', 'nested', 'media.md'),
      readFileSync(path.join(cfg.paths.docs, 'pages', 'nested', 'media.md'), 'utf8').replace('title: Media', 'title: Media Single Parse'),
    );
    const check3 = await store.check({
      key: 'pages/nested/media',
      baseHash: inPlaceSave.currentHash,
      includeDocumentOnChange: true,
    });
    assert.equal(check3.status, 'conflict');
    assert.equal(check3.document.metadata.title, 'Media Single Parse');
    assert.equal(rescanCalls, 0, 'single-page check must never run a project-wide rescan');

    // Folder structure defines parent; adding removed parent frontmatter fails single-page check, and removing it recovers
    const guidesDir = path.join(cfg.paths.docs, 'pages', 'guides');
    mkdirSync(guidesDir, { recursive: true });
    const childPath = path.join(guidesDir, 'child.md');
    writeFileSync(path.join(guidesDir, 'index.md'), '---\ntitle: Guides\n---\n');
    writeFileSync(childPath, '---\ntitle: Child\n---\n\nHi.\n');
    store.rescan();
    const childOrig = store.byKey.get('pages/guides/child');
    assert.equal(childOrig.parentKey, 'pages/guides/index');

    writeFileSync(childPath, '---\ntitle: Child\nparent: other\n---\n\nHi.\n');
    const invalidParentCheck = await store.check({
      key: 'pages/guides/child',
      baseHash: childOrig.baseHash,
      includeDocumentOnChange: true,
    });
    assert.equal(invalidParentCheck.status, 'invalid');
    assert.match(invalidParentCheck.message, /parent/i);

    writeFileSync(childPath, '---\ntitle: Child\n---\n\nRecovered.\n');
    const childCheck = await store.check({
      key: 'pages/guides/child',
      baseHash: childOrig.baseHash,
      includeDocumentOnChange: true,
    });
    assert.equal(childCheck.status, 'conflict');
    assert.equal(childCheck.document.parentKey, 'pages/guides/index');
  }, { postTypes: { pages: { titlePattern: '%title% (| %parent%) | %site-title%' } } });
});

test('Workflow 6: saveRecoveryCopy writes exclusive private draft from reviewed base without agent body and rejects symlinks', async () => {
  await withTempProject(async (dir, cfg) => {
    const indexPath = path.join(cfg.paths.docs, 'pages', 'index.md');
    writeFileSync(indexPath, '---\ntitle: Original\n---\n\nBase body.\n');
    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const baseHash = store.byKey.get('pages/index').baseHash;

    // Agent edits file on disk
    writeFileSync(indexPath, '---\ntitle: Agent Edit\n---\n\nAGENT_ONLY_BODY.\n');

    const res = await store.saveRecoveryCopy({
      key: 'pages/index',
      baseHash,
      metadata: { title: 'Human Dirty Title', order: 7, seo: { description: 'Unsaved meta description' } },
      postContent: '<!-- wp:paragraph --><p>HUMAN_DIRTY_BODY</p><!-- /wp:paragraph -->',
    });
    assert.equal(res.status, 'ok');
    assert.ok(res.relativePath.startsWith('.gutendocs/recovery/'));
    assert.equal(statSync(res.recoveryPath).mode & 0o777, 0o600);
    const saved = readFileSync(res.recoveryPath, 'utf8');
    assert.match(saved, /HUMAN_DIRTY_BODY/);
    assert.match(saved, /status:\s*draft/);
    assert.match(saved, /order:\s*7/);
    assert.match(saved, /Unsaved meta description/);
    assert.doesNotMatch(saved, /AGENT_ONLY_BODY/);
    assert.match(readFileSync(indexPath, 'utf8'), /AGENT_ONLY_BODY/, 'agent file must stay untouched');

    // Symlink recovery directory is rejected
    rmSync(path.join(dir, '.gutendocs', 'recovery'), { recursive: true, force: true });
    const outside = path.join(dir, 'outside-rec');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(dir, '.gutendocs', 'recovery'));
    const blocked = await store.saveRecoveryCopy({ key: 'pages/index', baseHash, metadata: { title: 'X' }, postContent: '<p>x</p>' });
    assert.equal(blocked.status, 'error');
  });
});

test('Arch #6 & #10: stageMedia writes once directly into project dir and saveThemeFiles copies bundled theme on first customization', async () => {
  await withTempProject(async (dir, cfg) => {
    const store = new DocumentStore({ config: cfg, bundledThemeDir: path.join(REPO_ROOT, 'src', 'theme') });
    store.initialize();

    const up1 = await store.stageMedia({ ownerKey: 'pages/index', filename: 'diagram.png', base64Data: Buffer.from('IMG1').toString('base64') });
    assert.equal(up1.status, 'ok');
    assert.equal(up1.docsRelativePath, 'pages/assets/diagram.png');
    assert.equal(readFileSync(path.join(cfg.paths.docs, 'pages', 'assets', 'diagram.png'), 'utf8'), 'IMG1');

    // Second upload with same name allocates unique suffix without clobbering
    const up2 = await store.stageMedia({ ownerKey: 'pages/index', filename: 'diagram.png', base64Data: Buffer.from('IMG2').toString('base64') });
    assert.equal(up2.status, 'ok');
    assert.equal(up2.docsRelativePath, 'pages/assets/diagram-2.png');

    // Forbidden extension rejected
    const bad = await store.stageMedia({ ownerKey: 'pages/index', filename: 'evil.php', base64Data: Buffer.from('<?php').toString('base64') });
    assert.equal(bad.status, 'invalid');

    // Site Editor first customization copies bundled theme into project themes/gutendocs/ and writes files
    const themeRes = await store.saveThemeFiles({
      themeSlug: 'gutendocs',
      files: [
        { path: 'parts/header.html', content: '<!-- wp:site-title /-->' },
        { path: 'theme.json', content: '{"version":3}\n' },
      ],
    });
    assert.equal(themeRes.status, 'ok');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'gutendocs', 'style.css')), true);
    assert.equal(readFileSync(path.join(cfg.paths.themes, 'gutendocs', 'parts', 'header.html'), 'utf8'), '<!-- wp:site-title /-->');

    // Reject disallowed theme paths
    const badTheme = await store.saveThemeFiles({ themeSlug: 'gutendocs', files: [{ path: 'functions.php', content: '<?php' }] });
    assert.equal(badTheme.status, 'invalid');
  });
});

test('GD-49: saveThemeFiles copies stock WordPress block theme from coreThemesDir safely without clobbering or mutating core', async () => {
  await withTempProject(async (dir, cfg) => {
    // Seed default core themes dir under .gutendocs/wordpress/core/wp-content/themes/
    const coreThemesDir = path.join(dir, '.gutendocs', 'wordpress', 'core', 'wp-content', 'themes');
    const stockDir = path.join(coreThemesDir, 'twentytwentyfive');
    mkdirSync(path.join(stockDir, 'parts'), { recursive: true });
    writeFileSync(path.join(stockDir, 'style.css'), '/* Theme Name: Twenty Twenty-Five */\n');
    writeFileSync(path.join(stockDir, 'theme.json'), '{"version":3,"styles":{"color":{"background":"#ffffff"}}}\n');
    writeFileSync(path.join(stockDir, 'parts', 'header.html'), '<!-- wp:site-title /-->');

    // Missing style.css stock theme
    const brokenDir = path.join(coreThemesDir, 'broken-theme');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(path.join(brokenDir, 'theme.json'), '{"version":3}\n');

    // Symlinked stock theme and symlink inside stock theme
    const outsideDir = path.join(dir, 'outside-theme');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'style.css'), '/* Outside */\n');
    symlinkSync(outsideDir, path.join(coreThemesDir, 'symlink-theme'));

    const innerSymlinkDir = path.join(coreThemesDir, 'inner-symlink-theme');
    mkdirSync(innerSymlinkDir, { recursive: true });
    writeFileSync(path.join(innerSymlinkDir, 'style.css'), '/* Inner Symlink */\n');
    symlinkSync(path.join(outsideDir, 'style.css'), path.join(innerSymlinkDir, 'leak.css'));

    // Shared coreThemesDir passed explicitly into DocumentStore (no project-local .gutendocs/wordpress/core)
    const store = new DocumentStore({ config: cfg, bundledThemeDir: path.join(REPO_ROOT, 'src', 'theme'), coreThemesDir });
    store.initialize();

    // Invalid file path in batch must fail up-front without copying theme or writing partial files
    const badBatch = await store.saveThemeFiles({
      themeSlug: 'twentytwentyfive',
      files: [
        { path: 'theme.json', content: '{"version":3}\n' },
        { path: 'functions.php', content: '<?php\n' },
      ],
    });
    assert.equal(badBatch.status, 'invalid');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'twentytwentyfive')), false);

    const firstSave = await store.saveThemeFiles({
      themeSlug: 'twentytwentyfive',
      files: [
        { path: 'parts/header.html', content: '<!-- wp:site-title /--><!-- wp:navigation /-->' },
        { path: 'templates/page.html', content: '<!-- wp:post-content /-->' },
      ],
    });
    assert.equal(firstSave.status, 'ok');
    const projectThemeDir = path.join(cfg.paths.themes, 'twentytwentyfive');
    assert.equal(existsSync(path.join(projectThemeDir, 'style.css')), true);
    assert.equal(readFileSync(path.join(projectThemeDir, 'parts', 'header.html'), 'utf8'), '<!-- wp:site-title /--><!-- wp:navigation /-->');
    assert.equal(readFileSync(path.join(projectThemeDir, 'templates', 'page.html'), 'utf8'), '<!-- wp:post-content /-->');
    // Core theme directory remains untouched
    assert.equal(readFileSync(path.join(stockDir, 'parts', 'header.html'), 'utf8'), '<!-- wp:site-title /-->');
    assert.equal(existsSync(path.join(stockDir, 'templates', 'page.html')), false);

    // Subsequent save does not clobber existing custom files in project theme
    writeFileSync(path.join(projectThemeDir, 'custom-marker.txt'), 'keep-me');
    const secondSave = await store.saveThemeFiles({
      themeSlug: 'twentytwentyfive',
      files: [{ path: 'theme.json', content: '{"version":3}\n' }],
    });
    assert.equal(secondSave.status, 'ok');
    assert.equal(readFileSync(path.join(projectThemeDir, 'custom-marker.txt'), 'utf8'), 'keep-me');
    assert.equal(readFileSync(path.join(projectThemeDir, 'theme.json'), 'utf8'), '{"version":3}\n');

    // Rejections: missing style.css, symlinked theme, inner symlink, unknown theme
    const noStyle = await store.saveThemeFiles({ themeSlug: 'broken-theme', files: [{ path: 'theme.json', content: '{}\n' }] });
    assert.equal(noStyle.status, 'invalid');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'broken-theme')), false);

    const symTheme = await store.saveThemeFiles({ themeSlug: 'symlink-theme', files: [{ path: 'theme.json', content: '{}\n' }] });
    assert.equal(symTheme.status, 'invalid');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'symlink-theme')), false);

    const innerSym = await store.saveThemeFiles({ themeSlug: 'inner-symlink-theme', files: [{ path: 'theme.json', content: '{}\n' }] });
    assert.equal(innerSym.status, 'invalid');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'inner-symlink-theme')), false);

    const unknown = await store.saveThemeFiles({ themeSlug: 'nonexistent-theme', files: [{ path: 'theme.json', content: '{}\n' }] });
    assert.equal(unknown.status, 'invalid');

    // Custom explicit coreThemesDir option also works
    const customCoreDir = path.join(dir, 'custom-core-themes');
    mkdirSync(path.join(customCoreDir, 'customblock'), { recursive: true });
    writeFileSync(path.join(customCoreDir, 'customblock', 'style.css'), '/* Theme Name: Custom Block */\n');
    const customStore = new DocumentStore({ config: cfg, coreThemesDir: customCoreDir });
    customStore.initialize();
    const customRes = await customStore.saveThemeFiles({
      themeSlug: 'customblock',
      files: [{ path: 'theme.json', content: '{"version":3}\n' }],
    });
    assert.equal(customRes.status, 'ok');
    assert.equal(existsSync(path.join(cfg.paths.themes, 'customblock', 'style.css')), true);
  });
});

test('GD-33: media URL projection/reversal handles core/cover style, core/file, core/playlist-track, core/media-text, no-op bytes, sibling edits, and moves', async () => {
  await withTempProject(async (dir, cfg) => {
    const assetsDir = path.join(cfg.paths.docs, 'pages', 'guide', 'assets');
    mkdirSync(assetsDir, { recursive: true });
    for (const file of ['bg.jpg', 'spec.pdf', 'track.mp3', 'cover.png', 'side.png']) {
      writeFileSync(path.join(assetsDir, file), Buffer.from(file));
    }
    const pagePath = path.join(cfg.paths.docs, 'pages', 'guide', 'media.md');
    const initialSource = [
      '---',
      'title: Media Mix',
      '---',
      '',
      'Read [Home](../index.md) or [Docs](/guide/).',
      '',
      '<!-- wp:cover {"url":"./assets/bg.jpg?v=1"} -->',
      `<div class="wp-block-cover" style='background-image:url("./assets/bg.jpg?v=1&amp;fit=cover")'><div class="wp-block-cover__inner-container">`,
      '<!-- wp:paragraph --><p>Cover text</p><!-- /wp:paragraph -->',
      '</div></div>',
      '<!-- /wp:cover -->',
      '',
      '<!-- wp:file {"href":"./assets/spec.pdf#page=2"} -->',
      '<div class="wp-block-file"><a href="./assets/spec.pdf#page=2">Spec PDF</a><a href="./assets/spec.pdf?dl=1" class="wp-block-file__button" download>Download</a><object class="wp-block-file__embed" data="./assets/spec.pdf#page=2" type="application/pdf"></object></div>',
      '<!-- /wp:file -->',
      '',
      '<!-- wp:playlist-track {"src":"./assets/track.mp3","image":"./assets/cover.png?w=200"} /-->',
      '',
      '<!-- wp:media-text {"mediaLink":"./assets/side.png?x=1"} -->',
      '<div class="wp-block-media-text"><figure class="wp-block-media-text__media"><img src="./assets/side.png" alt="Side"/></figure></div>',
      '<!-- /wp:media-text -->',
      '',
    ].join('\n');
    writeFileSync(pagePath, initialSource, 'utf8');

    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const doc = store.byKey.get('pages/guide/media');
    const projected = store._projectDocForEdit(doc);
    assert.equal(
      projectPostContentMediaUrls(doc.postContent, { docsDir: cfg.paths.docs, docAbsPath: doc.absPath }),
      projected.postContent,
      'build-mode media projection must match edit-mode projection verbatim',
    );

    // Projected edit HTML rewrites all media refs while leaving ordinary links untouched
    assert.match(projected.postContent, /href="\.\.\/index\.md"/);
    assert.match(projected.postContent, /href="\/guide\/"/);
    assert.match(
      projected.postContent,
      /style='background-image:url\("\/wp-content\/gutendocs-media\/pages\/guide\/assets\/bg\.jpg\?v=1&amp;fit=cover"\)'/,
    );
    assert.match(projected.postContent, /"href":"\/wp-content\/gutendocs-media\/pages\/guide\/assets\/spec\.pdf#page=2"/);
    assert.match(projected.postContent, /<a href="\/wp-content\/gutendocs-media\/pages\/guide\/assets\/spec\.pdf#page=2">Spec PDF<\/a>/);
    assert.match(projected.postContent, /<a href="\/wp-content\/gutendocs-media\/pages\/guide\/assets\/spec\.pdf\?dl=1"/);
    assert.match(projected.postContent, /data="\/wp-content\/gutendocs-media\/pages\/guide\/assets\/spec\.pdf#page=2"/);
    assert.match(projected.postContent, /"image":"\/wp-content\/gutendocs-media\/pages\/guide\/assets\/cover\.png\?w=200"/);
    assert.match(projected.postContent, /"mediaLink":"\/wp-content\/gutendocs-media\/pages\/guide\/assets\/side\.png\?x=1"/);

    // 1. Exact no-op save preserves every original byte verbatim
    const noopRes = await store.save({
      key: 'pages/guide/media',
      baseHash: doc.baseHash,
      metadata: doc.metadata,
      postContent: projected.postContent,
    });
    assert.equal(noopRes.status, 'ok');
    assert.equal(readFileSync(pagePath, 'utf8'), initialSource);

    // 2. Sibling edit + transient _gd_m cache-buster strips _gd_m and preserves untouched media quotes/entities/queries
    const editedPost = projected.postContent
      .replace('Cover text', 'Updated cover text')
      .replace('/assets/cover.png?w=200', '/assets/cover.png?w=200&_gd_m=abc123');
    const editRes = await store.save({
      key: 'pages/guide/media',
      baseHash: noopRes.currentHash,
      metadata: doc.metadata,
      postContent: editedPost,
    });
    assert.equal(editRes.status, 'ok');
    const afterEdit = readFileSync(pagePath, 'utf8');
    assert.equal(afterEdit, initialSource.replace('Cover text', 'Updated cover text'));
    assert.doesNotMatch(afterEdit, /_gd_m=/);

    // 3. Move to a shallower folder rebases every media reference cleanly
    const movedRes = await store.save({
      key: 'pages/guide/media',
      newKey: 'pages/moved-media',
      baseHash: editRes.currentHash,
      metadata: doc.metadata,
      postContent: editRes.postContent,
    });
    assert.equal(movedRes.status, 'ok');
    const movedText = readFileSync(path.join(cfg.paths.docs, 'pages', 'moved-media.md'), 'utf8');
    assert.match(movedText, /style='background-image:url\("\.\/guide\/assets\/bg\.jpg\?v=1&amp;fit=cover"\)'/);
    assert.match(movedText, /"href":"\.\/guide\/assets\/spec\.pdf#page=2"/);
    assert.match(movedText, /<a href="\.\/guide\/assets\/spec\.pdf#page=2">Spec PDF<\/a>/);
    assert.match(movedText, /data="\.\/guide\/assets\/spec\.pdf#page=2"/);
    assert.match(movedText, /"image":"\.\/guide\/assets\/cover\.png\?w=200"/);
    assert.match(movedText, /"mediaLink":"\.\/guide\/assets\/side\.png\?x=1"/);
  });
});

test('GD-33: DocumentStore persists footnotes across create, update, empty/default echoes, clear, invalid JSON, and recovery', async () => {
  await withTempProject(async (dir, cfg) => {
    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // 1. Create with empty '' / '[]' omits footnotes; invalid JSON returns invalid cleanly
    const badCreate = await store.save({
      key: 'pages/bad-fn',
      baseHash: null,
      metadata: { title: 'Bad Fn', footnotes: '{not-json' },
      postContent: '<!-- wp:paragraph --><p>Hi</p><!-- /wp:paragraph -->',
    });
    assert.equal(badCreate.status, 'invalid');
    assert.equal(existsSync(path.join(cfg.paths.docs, 'pages', 'bad-fn.md')), false);

    const cleanCreate = await store.save({
      key: 'pages/clean-fn',
      baseHash: null,
      metadata: { title: 'Clean Fn', footnotes: '' },
      postContent: '<!-- wp:paragraph --><p>No notes</p><!-- /wp:paragraph -->',
    });
    assert.equal(cleanCreate.status, 'ok');
    assert.doesNotMatch(readFileSync(path.join(cfg.paths.docs, 'pages', 'clean-fn.md'), 'utf8'), /footnotes:/);

    // 2. Create with valid footnotes
    const fnJson = '[{"id":"fn1","content":"<em>First</em> note"}]';
    const created = await store.save({
      key: 'pages/with-fn',
      baseHash: null,
      metadata: { title: 'With Fn', footnotes: fnJson },
      postContent: '<!-- wp:paragraph --><p>Body</p><!-- /wp:paragraph -->',
    });
    assert.equal(created.status, 'ok');
    assert.equal(created.metadata.footnotes, fnJson);

    // 3. Omitted footnotes (e.g. Quick Edit) leaves footnotes untouched
    const quickEdited = await store.save({
      key: 'pages/with-fn',
      baseHash: created.currentHash,
      metadata: { title: 'With Fn Renamed', status: 'publish', order: 0 },
      postContent: created.document.postContent,
    });
    assert.equal(quickEdited.status, 'ok');
    assert.equal(quickEdited.metadata.footnotes, fnJson);

    // 4. Invalid footnotes on update fails cleanly as invalid
    const badUpdate = await store.save({
      key: 'pages/with-fn',
      baseHash: quickEdited.currentHash,
      metadata: { title: 'With Fn Renamed', footnotes: '[{"id":"","content":"x"}]' },
      postContent: quickEdited.postContent,
    });
    assert.equal(badUpdate.status, 'invalid');

    // 5. Explicit clear via '' removes footnotes key from frontmatter
    const cleared = await store.save({
      key: 'pages/with-fn',
      baseHash: quickEdited.currentHash,
      metadata: { title: 'With Fn Renamed', footnotes: '' },
      postContent: quickEdited.postContent,
    });
    assert.equal(cleared.status, 'ok');
    assert.equal(cleared.metadata.footnotes, undefined);
    assert.doesNotMatch(readFileSync(path.join(cfg.paths.docs, 'pages', 'with-fn.md'), 'utf8'), /footnotes:/);

    // 6. Explicitly authored empty footnotes: '[]' stays preserved on default WP '' / '[]' echoes
    const authoredEmptyPath = path.join(cfg.paths.docs, 'pages', 'empty-fn.md');
    const authoredEmptyRaw = "---\ntitle: Empty Authored\nfootnotes: '[]'\n---\n\nBody.\n";
    writeFileSync(authoredEmptyPath, authoredEmptyRaw, 'utf8');
    store.rescan();
    const emptyDoc = store.byKey.get('pages/empty-fn');
    const echoed = await store.save({
      key: 'pages/empty-fn',
      baseHash: emptyDoc.baseHash,
      metadata: { title: 'Empty Authored', footnotes: '' },
      postContent: emptyDoc.postContent,
    });
    assert.equal(echoed.status, 'ok');
    assert.equal(readFileSync(authoredEmptyPath, 'utf8'), authoredEmptyRaw);

    // 7. Recovery preserves valid footnotes and normalizes empty WP '' without dropping metadata
    const recValid = await store.saveRecoveryCopy({
      key: 'pages/clean-fn',
      baseHash: cleanCreate.currentHash,
      metadata: { title: 'Recovered Notes', footnotes: fnJson },
      postContent: '<!-- wp:paragraph --><p>Unsaved</p><!-- /wp:paragraph -->',
    });
    assert.equal(recValid.status, 'ok');
    assert.match(readFileSync(recValid.recoveryPath, 'utf8'), /footnotes:/);

    const recEmpty = await store.saveRecoveryCopy({
      key: 'pages/clean-fn',
      baseHash: cleanCreate.currentHash,
      metadata: { title: 'Recovered Clean', footnotes: '' },
      postContent: '<!-- wp:paragraph --><p>Unsaved</p><!-- /wp:paragraph -->',
    });
    assert.equal(recEmpty.status, 'ok');
    assert.doesNotMatch(readFileSync(recEmpty.recoveryPath, 'utf8'), /footnotes:/);
  });
});

test('GD-33: saveThemeFiles persists siteTagline and logo via settings-only payload without theme dir and rejects invalid/mixed payloads', async () => {
  await withTempProject(async (dir, cfg) => {
    const store = new DocumentStore({ config: cfg });
    store.initialize();

    // Stage logo media via stageMedia, then persist siteTagline + logo via settings-only saveThemeFiles (no themes/ dir)
    const staged = await store.stageMedia({
      ownerKey: 'pages/index',
      filename: 'site-logo.png',
      base64Data: Buffer.from('fake-png-logo').toString('base64'),
    });
    assert.equal(staged.status, 'ok');

    const saved = await store.saveThemeFiles({
      files: [],
      settings: { siteTagline: 'Built with Gutendocs', logo: staged.docsRelativePath },
    });
    assert.equal(saved.status, 'ok');
    assert.equal(saved.settingsSaved, true);
    assert.equal(existsSync(cfg.paths.themes), false, 'settings-only save must not create themes/ dir');

    const { loadConfig } = await import('../../src/config/index.js');
    const reloaded = loadConfig(dir);
    assert.equal(reloaded.siteTagline, 'Built with Gutendocs');
    assert.equal(reloaded.logo, staged.docsRelativePath);

    // Clear both via null
    const cleared = await store.saveThemeFiles({
      files: [],
      settings: { siteTagline: null, logo: null },
    });
    assert.equal(cleared.status, 'ok');
    assert.equal(cleared.settingsSaved, true);
    const reloadedCleared = loadConfig(dir);
    assert.equal(reloadedCleared.siteTagline, '');
    assert.equal(reloadedCleared.logo, null);
    const rawJson = JSON.parse(readFileSync(path.join(dir, 'gutendocs.json'), 'utf8'));
    assert.equal(Object.hasOwn(rawJson, 'siteTagline'), false);
    assert.equal(Object.hasOwn(rawJson, 'logo'), false);

    // Reject unknown/removed keys, numeric IDs, unsafe paths, missing files, and mixed files + settings
    const badPayloads = [
      { files: [], settings: { siteTitle: 'Disallowed' } },
      { files: [], settings: { title: 'Disallowed' } },
      { files: [], settings: { tagline: 'Removed legacy key' } },
      { files: [], settings: { unknown: 'x' } },
      { files: [], settings: { logo: 42 } },
      { files: [], settings: { logo: 'https://example.org/logo.png' } },
      { files: [], settings: { logo: '../escape.png' } },
      { files: [], settings: { logo: 'pages/assets/missing.png' } },
      { files: [{ path: 'theme.json', content: '{}' }], settings: { siteTagline: 'Mixed' } },
    ];
    for (const payload of badPayloads) {
      const res = await store.saveThemeFiles(payload);
      assert.equal(res.status, 'invalid', `Expected invalid for ${JSON.stringify(payload)}`);
    }
  });
});

test('DocumentStore.check() uses stat-signature fast path while detecting media edits, same-ms edits, symlinks, and deletes', async () => {
  await withTempProject(async (dir, cfg) => {
    const assetsDir = path.join(cfg.paths.docs, 'pages', 'assets');
    mkdirSync(assetsDir, { recursive: true });
    const imgPath = path.join(assetsDir, 'pic.png');
    writeFileSync(imgPath, 'IMG-V1');
    const mdPath = path.join(cfg.paths.docs, 'pages', 'fast.md');
    writeFileSync(mdPath, '---\ntitle: Fast\n---\n\n![Pic](./assets/pic.png)\n');

    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const doc = store.byKey.get('pages/fast');
    const origHash = doc.baseHash;

    // First check populates _statSig
    const c1 = await store.check({ key: 'pages/fast', baseHash: origHash });
    assert.equal(c1.status, 'ok');
    assert.ok(doc._statSig, 'first check must cache stat signature');

    // Fast path skips file read & SHA-256 while still checking referenced media stamp
    doc.baseHash = 'fast-path-sentinel';
    const cFast = await store.check({ key: 'pages/fast', baseHash: 'fast-path-sentinel' });
    assert.equal(cFast.status, 'ok');
    assert.equal(cFast.currentHash, 'fast-path-sentinel');
    assert.equal(cFast.mediaStamp, c1.mediaStamp);

    writeFileSync(imgPath, 'IMG-V2-LONGER');
    const cMedia = await store.check({ key: 'pages/fast', baseHash: 'fast-path-sentinel' });
    assert.equal(cMedia.status, 'ok');
    assert.equal(cMedia.currentHash, 'fast-path-sentinel');
    assert.notEqual(cMedia.mediaStamp, c1.mediaStamp);
    doc.baseHash = origHash;

    // Same-millisecond content edit (atomic rename -> new inode/size) invalidates fast path
    writeFileAtomic(mdPath, Buffer.from('---\ntitle: Fast Updated\n---\n\n![Pic](./assets/pic.png)\n'));
    const cEdited = await store.check({ key: 'pages/fast', baseHash: origHash, includeDocumentOnChange: true });
    assert.equal(cEdited.status, 'conflict');
    assert.equal(cEdited.document.metadata.title, 'Fast Updated');
    assert.ok(store.byKey.get('pages/fast')._statSig);

    // Replacing with a symlink is rejected as invalid
    const outside = path.join(dir, 'outside.md');
    writeFileSync(outside, '---\ntitle: Escape\n---\n');
    rmSync(mdPath);
    symlinkSync(outside, mdPath);
    const cSym = await store.check({ key: 'pages/fast', baseHash: cEdited.currentHash });
    assert.equal(cSym.status, 'invalid');

    // Deleting file returns missing
    rmSync(mdPath);
    const cMissing = await store.check({ key: 'pages/fast', baseHash: cEdited.currentHash });
    assert.equal(cMissing.status, 'missing');
    assert.equal(cMissing.retired, true);
  });
});

test('date, modifiedGmt, and customMeta round-trip through DocumentStore.save(), check(), and projectDocumentForBridge()', async () => {
  await withTempProject(async (_dir, cfg) => {
    const mdPath = path.join(cfg.paths.docs, 'pages', 'post.md');
    const initialSource = [
      '---',
      'title: Launch Post',
      'date: 2026-05-01T14:30:00+02:00',
      "author: 'Steffi' # keep author",
      'rating: 5',
      '---',
      '',
      'Hello world.',
      '',
    ].join('\n');
    writeFileSync(mdPath, initialSource, 'utf8');
    const fixedTime = new Date('2026-08-10T09:15:30Z');
    utimesSync(mdPath, fixedTime, fixedTime);

    const store = new DocumentStore({ config: cfg });
    store.initialize();
    const doc = store.byKey.get('pages/post');
    assert.equal(doc.metadata.date, '2026-05-01T14:30:00+02:00');
    assert.equal(doc.modifiedGmt, '2026-08-10 09:15:30');
    assert.deepEqual(doc.customMeta, { author: 'Steffi', rating: 5 });

    const bridged = projectDocumentForBridge(doc, { docsDir: cfg.paths.docs });
    assert.equal(bridged.dateGmt, '2026-05-01 12:30:00');
    assert.equal(bridged.modifiedGmt, '2026-08-10 09:15:30');
    assert.deepEqual(bridged.customMeta, { author: 'Steffi', rating: 5 });

    // 1. Save omitting date and hasCustomMeta preserves both byte-for-byte
    const bodySave = await store.save({
      key: 'pages/post',
      baseHash: doc.baseHash,
      metadata: { title: 'Launch Post', status: 'publish', order: 0 },
      postContent: doc.postContent.replace('Hello', 'Updated'),
    });
    assert.equal(bodySave.status, 'ok');
    assert.equal(bodySave.document.dateGmt, '2026-05-01 12:30:00');
    assert.deepEqual(bodySave.document.customMeta, { author: 'Steffi', rating: 5 });
    assert.match(readFileSync(mdPath, 'utf8'), /author: 'Steffi' # keep author/);
    assert.match(readFileSync(mdPath, 'utf8'), /date: 2026-05-01T14:30:00\+02:00/);

    // 2. Save updating date and customMeta (keep author untouched, update rating, add tags)
    const metaSave = await store.save({
      key: 'pages/post',
      baseHash: bodySave.currentHash,
      metadata: { title: 'Launch Post', date: '2026-06-20' },
      postContent: bodySave.postContent,
      hasCustomMeta: true,
      customMeta: { author: 'Steffi', rating: 4, tags: ['release', 'v2'] },
    });
    assert.equal(metaSave.status, 'ok');
    assert.equal(metaSave.document.dateGmt, '2026-06-20 00:00:00');
    assert.deepEqual(metaSave.document.customMeta, { author: 'Steffi', rating: 4, tags: ['release', 'v2'] });
    assert.match(metaSave.document.modifiedGmt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const afterMetaText = readFileSync(mdPath, 'utf8');
    assert.match(afterMetaText, /author: 'Steffi' # keep author/);
    assert.match(afterMetaText, /date: 2026-06-20/);
    assert.match(afterMetaText, /rating: 4/);

    // 3. Invalid date fails cleanly without modifying file
    const badDate = await store.save({
      key: 'pages/post',
      baseHash: metaSave.currentHash,
      metadata: { title: 'Launch Post', date: '2026-02-30' },
      postContent: metaSave.postContent,
    });
    assert.equal(badDate.status, 'invalid');
    assert.equal(readFileSync(mdPath, 'utf8'), afterMetaText);

    // 4. Clearing date via null and removing a customMeta key
    const clearSave = await store.save({
      key: 'pages/post',
      baseHash: metaSave.currentHash,
      metadata: { title: 'Launch Post', date: null },
      postContent: metaSave.postContent,
      hasCustomMeta: true,
      customMeta: { author: 'Steffi' },
    });
    assert.equal(clearSave.status, 'ok');
    assert.equal(clearSave.document.dateGmt, null);
    assert.deepEqual(clearSave.document.customMeta, { author: 'Steffi' });
    assert.doesNotMatch(readFileSync(mdPath, 'utf8'), /^date:/m);

    // 5. External mtime + frontmatter update reflected by single-page check()
    const extTime = new Date('2026-11-05T16:45:00Z');
    writeFileSync(
      mdPath,
      '---\ntitle: External Edit\ndate: 2026-11-01\nsource: agent\n---\n\nExternal body.\n',
      'utf8',
    );
    utimesSync(mdPath, extTime, extTime);
    const checked = await store.check({
      key: 'pages/post',
      baseHash: clearSave.currentHash,
      includeDocumentOnChange: true,
    });
    assert.equal(checked.status, 'conflict');
    assert.equal(checked.document.dateGmt, '2026-11-01 00:00:00');
    assert.equal(checked.document.modifiedGmt, '2026-11-05 16:45:00');
    assert.deepEqual(checked.document.customMeta, { source: 'agent' });

    // 6. Create new document with date and customMeta
    const created = await store.save({
      key: 'pages/fresh-dated',
      baseHash: null,
      metadata: { title: 'Fresh Dated', date: '2026-12-01T08:00:00Z' },
      postContent: '<!-- wp:paragraph --><p>Created.</p><!-- /wp:paragraph -->',
      hasCustomMeta: true,
      customMeta: { category_slug: 'news', featured: true },
    });
    assert.equal(created.status, 'ok');
    assert.equal(created.document.dateGmt, '2026-12-01 08:00:00');
    assert.deepEqual(created.document.customMeta, { category_slug: 'news', featured: true });
    assert.match(created.document.modifiedGmt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

test('GD-78: collectMediaManifest and syncMedia discover all referenced assets, assign deterministic primary pages, and track updates/deletes', async () => {
  await withTempProject(async (dir, cfg) => {
    const docsDir = cfg.paths.docs;
    const filesToSeed = [
      'assets/logo.svg', 'assets/default-og.png', 'assets/shared-order.png',
      'pages/assets/home-img.png', 'pages/assets/home-og.png', 'pages/assets/clip.mp3',
      'pages/assets/demo.mp4', 'pages/assets/manual.pdf', 'pages/assets/bundle.zip',
      'pages/assets/gallery-1.png', 'pages/assets/cover-bg.jpg', 'pages/assets/side.png',
      'pages/assets/retina-2x.png', 'pages/assets/track.wav',
      'pages/assets/orphan-unreferenced.png', 'pages/assets/in-code-only.png',
      'pages/assets/unsafe.php', 'pages/assets/page-link.html',
      'pages/guide/assets/shared-featured.png', 'pages/guide/assets/shared-folder.png',
    ];
    for (const rel of filesToSeed) {
      const full = path.join(docsDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, Buffer.from(`bytes:${rel}`));
    }

    const configPath = path.join(dir, 'gutendocs.json');
    const rawConfig = {
      version: 1,
      siteTitle: 'Media Manifest Test',
      logo: './assets/logo.svg',
      defaults: { seo: { image: './assets/default-og.png' } },
    };
    writeFileSync(configPath, JSON.stringify(rawConfig, null, 2), 'utf8');
    const liveCfg = validateConfig(rawConfig, { projectRoot: dir, configPath });

    // Alpha sorts before Guide and references all asset types + shared/excluded candidates
    writeFileSync(
      path.join(docsDir, 'pages', 'alpha.md'),
      [
        '---',
        'title: Alpha',
        'order: 1',
        'seo:',
        '  image: ./assets/home-og.png',
        '---',
        '',
        '![Home](./assets/home-img.png)',
        '![Shared Featured](./guide/assets/shared-featured.png)',
        '![Shared Folder](./guide/assets/shared-folder.png)',
        '![Shared Order](../assets/shared-order.png)',
        '![External](https://example.com/remote.png)',
        '![Missing](./assets/does-not-exist.png)',
        '',
        '```html\n<img src="./assets/in-code-only.png" alt="Code only" />\n```',
        '',
        '<a href="./assets/unsafe.php">Bad</a> <a href="./assets/page-link.html">HTML</a> <a href="./guide/index.md">MD</a> [Escape](../../../gutendocs.json)',
        'Download [Archive](./assets/bundle.zip?dl=1).',
        '<figure><img src="./assets/home-img.png" srcset="./assets/home-img.png 1x, ./assets/retina-2x.png 2x" alt="Retina" /></figure>',
        '<!-- wp:gallery {"linkTo":"none"} --><figure class="wp-block-gallery has-nested-images"><!-- wp:image --><figure class="wp-block-image"><img src="./assets/gallery-1.png" alt="G1"/></figure><!-- /wp:image --></figure><!-- /wp:gallery -->',
        '<!-- wp:audio --><figure class="wp-block-audio"><audio controls src="./assets/clip.mp3"></audio></figure><!-- /wp:audio -->',
        '<!-- wp:video --><figure class="wp-block-video"><video controls src="./assets/demo.mp4"></video></figure><!-- /wp:video -->',
        '<!-- wp:file {"href":"./assets/manual.pdf#page=2"} --><div class="wp-block-file"><a href="./assets/manual.pdf#page=2">Manual</a></div><!-- /wp:file -->',
        '<!-- wp:cover {"url":"./assets/cover-bg.jpg"} --><div class="wp-block-cover" style="background-image:url(./assets/cover-bg.jpg)"><div class="wp-block-cover__inner-container"><!-- wp:paragraph --><p>Cover</p><!-- /wp:paragraph --></div></div><!-- /wp:cover -->',
        '<!-- wp:media-text {"mediaUrl":"./assets/side.png","mediaLink":"./assets/side.png"} --><div class="wp-block-media-text"><figure class="wp-block-media-text__media"><img src="./assets/side.png" alt="Side"/></figure></div><!-- /wp:media-text -->',
        '<!-- wp:playlist-track {"src":"./assets/track.wav"} /-->',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(docsDir, 'pages', 'guide', 'index.md'),
      '---\ntitle: Guide\norder: 2\nfeaturedImage: ./assets/shared-featured.png\n---\n\n![Folder](./assets/shared-folder.png)\n![Order](../../assets/shared-order.png)\n',
      'utf8',
    );

    const store = new DocumentStore({ config: liveCfg });
    store.initialize();

    const manifest = store.collectMediaManifest();
    const byRel = new Map(manifest.items.map((item) => [item.relPath, item]));
    assert.equal(manifest.items.length, byRel.size);

    const expectedParents = {
      'assets/logo.svg': null,
      'assets/default-og.png': null,
      'pages/assets/home-img.png': 'pages/alpha',
      'pages/assets/home-og.png': 'pages/alpha',
      'pages/assets/clip.mp3': 'pages/alpha',
      'pages/assets/demo.mp4': 'pages/alpha',
      'pages/assets/manual.pdf': 'pages/alpha',
      'pages/assets/bundle.zip': 'pages/alpha',
      'pages/assets/gallery-1.png': 'pages/alpha',
      'pages/assets/cover-bg.jpg': 'pages/alpha',
      'pages/assets/side.png': 'pages/alpha',
      'pages/assets/retina-2x.png': 'pages/alpha',
      'pages/assets/track.wav': 'pages/alpha',
      'pages/guide/assets/shared-featured.png': 'pages/guide/index',
      'pages/guide/assets/shared-folder.png': 'pages/guide/index',
      'assets/shared-order.png': 'pages/alpha',
    };
    for (const [rel, parentKey] of Object.entries(expectedParents)) {
      assert.equal(byRel.get(rel)?.parentKey, parentKey, `parent mismatch for ${rel}`);
    }
    assert.equal(byRel.get('pages/assets/manual.pdf')?.filesize, Buffer.byteLength('bytes:pages/assets/manual.pdf'));

    for (const excluded of [
      'pages/assets/orphan-unreferenced.png', 'pages/assets/in-code-only.png',
      'pages/assets/does-not-exist.png', 'pages/assets/unsafe.php',
      'pages/assets/page-link.html', 'pages/guide/index.md',
    ]) {
      assert.equal(byRel.has(excluded), false, `expected ${excluded} excluded`);
    }

    // syncMedia: unchanged short-circuit, checkRelPath, and sessionUploads presence check
    assert.equal((await store.syncMedia({ knownHash: manifest.manifestHash })).unchanged, true);
    assert.equal((await store.syncMedia({ checkRelPath: 'pages/assets/manual.pdf' })).referenced, true);
    assert.equal((await store.syncMedia({ checkRelPath: 'pages/assets/orphan-unreferenced.png' })).referenced, false);

    const staged = await store.stageMedia({
      ownerKey: 'pages/alpha',
      filename: 'session-draft.png',
      base64Data: Buffer.from('SESSION_IMG').toString('base64'),
    });
    assert.equal(staged.status, 'ok');
    const sessionCheck = await store.syncMedia({
      knownHash: manifest.manifestHash,
      sessionUploads: [staged.docsRelativePath, 'pages/assets/deleted-session.png'],
    });
    assert.equal(sessionCheck.unchanged, false);
    assert.deepEqual(sessionCheck.missingSessionUploads, ['pages/assets/deleted-session.png']);

    // Saving a page that references logo.svg & clears featuredImage updates primary owners on next syncMedia
    const guideDoc = store.byKey.get('pages/guide/index');
    const guideSave = await store.save({
      key: 'pages/guide/index',
      baseHash: guideDoc.baseHash,
      metadata: guideDoc.metadata,
      hasFeaturedImage: true,
      featuredImage: null,
      postContent:
        '<!-- wp:image --><figure class="wp-block-image"><img src="/wp-content/gutendocs-media/assets/logo.svg" alt="Logo"/></figure><!-- /wp:image -->',
    });
    assert.equal(guideSave.status, 'ok');
    const syncedAfterSave = await store.syncMedia({ knownHash: manifest.manifestHash });
    assert.equal(syncedAfterSave.unchanged, false);
    const afterSaveMap = new Map(syncedAfterSave.items.map((i) => [i.relPath, i]));
    assert.equal(afterSaveMap.get('assets/logo.svg')?.parentKey, 'pages/guide/index');
    assert.equal(afterSaveMap.get('pages/guide/assets/shared-featured.png')?.parentKey, 'pages/alpha');

    // Editing gutendocs.json on disk to remove defaults.seo.image updates manifest without restart
    const nextCfg = { ...rawConfig };
    delete nextCfg.defaults;
    writeFileSync(configPath, JSON.stringify(nextCfg, null, 2), 'utf8');
    const afterCfgEdit = await store.syncMedia({ knownHash: syncedAfterSave.manifestHash });
    assert.equal(afterCfgEdit.unchanged, false);
    assert.equal(afterCfgEdit.items.some((i) => i.relPath === 'assets/default-og.png'), false);

    // Deleting Guide reverts logo.svg to unattached
    const delRes = await store.delete({ key: 'pages/guide/index', baseHash: guideSave.currentHash });
    assert.equal(delRes.status, 'ok');
    const afterDel = new Map((await store.syncMedia({ knownHash: afterCfgEdit.manifestHash })).items.map((i) => [i.relPath, i]));
    assert.equal(afterDel.get('assets/logo.svg')?.parentKey, null);
  });
});

test('GD-73: DocumentStore preserves existing mixed-case filenames (.MD/Index/posts/CPT) on save & refresh, links media, and creates new files lowercase', async () => {
  await withTempProject(
    async (_dir, cfg) => {
      const docsDir = cfg.paths.docs;
      const pagesDir = path.join(docsDir, 'pages');
      const guidesDir = path.join(pagesDir, 'Guides');
      const refDir = path.join(pagesDir, 'Ref');
      const postsDir = path.join(docsDir, 'posts');
      const handbooksDir = path.join(docsDir, 'handbooks', 'Getting-Started');
      for (const d of [path.join(guidesDir, 'assets'), refDir, postsDir, handbooksDir]) mkdirSync(d, { recursive: true });

      const guidesIndexPath = path.join(guidesDir, 'Index.md');
      const releasePath = path.join(guidesDir, 'Release-Notes.MD');
      const postPath = path.join(postsDir, 'Hello-World.md');
      const handbookPath = path.join(handbooksDir, 'Install.MD');
      writeFileSync(path.join(pagesDir, 'Index.md'), '---\ntitle: Home\n---\n\nHome.\n');
      writeFileSync(guidesIndexPath, '---\ntitle: Guides\n---\n\nGuides index.\n');
      writeFileSync(releasePath, '---\ntitle: Release Notes\nfeaturedImage: ./assets/Hero.png\naliases:\n  - /Old-Path/Setup\n---\n\nInitial mixed-case body.\n');
      writeFileSync(path.join(refDir, 'Deep.md'), '---\ntitle: Deep\n---\n\nDeep.\n');
      writeFileSync(postPath, '---\ntitle: Hello World\ndate: 2026-05-14\n---\n\nInitial post.\n');
      writeFileSync(handbookPath, '---\ntitle: Install Handbook\n---\n\nInitial handbook.\n');
      writeFileSync(path.join(guidesDir, 'assets', 'Hero.png'), Buffer.from('HERO_PNG'));

      const store = new DocumentStore({ config: cfg });
      store.initialize();

      const doc = store.byKey.get('pages/guides/release-notes');
      assert.equal(doc?.relPath, 'pages/Guides/Release-Notes.MD');
      assert.equal(doc?.route, '/guides/release-notes/');
      assert.equal(doc?.parentKey, 'pages/guides/index');
      assert.equal(store.byKey.get('handbooks/getting-started/install')?.route, '/docs/getting-started/install/');

      const heroItem = (await store.syncMedia()).items.find((i) => i.relPath === 'pages/Guides/assets/Hero.png');
      assert.equal(heroItem?.parentKey, 'pages/guides/release-notes');

      // In-place saves preserve exact mixed-case filenames & extensions without duplicates
      const savedHashes = new Map();
      for (const { key, title, body, file, dir, expectedEntries, route, extra = {}, matchExtra = null } of [
        {
          key: 'pages/guides/release-notes', title: 'Release Notes Updated', body: 'Updated in place.',
          file: releasePath, dir: guidesDir, expectedEntries: ['Index.md', 'Release-Notes.MD', 'assets'],
          route: '/guides/release-notes/', extra: { hasOverrides: true, overrides: { aliases: ['/New-Alias/Path'] } },
          matchExtra: /- \/new-alias\/path\//,
        },
        {
          key: 'pages/guides/index', title: 'Guides Updated', body: 'Updated guides index.',
          file: guidesIndexPath, dir: guidesDir, expectedEntries: ['Index.md', 'Release-Notes.MD', 'assets'],
        },
        {
          key: 'posts/hello-world', title: 'Hello World', body: 'Updated post.',
          file: postPath, dir: postsDir, expectedEntries: ['Hello-World.md'],
        },
        {
          key: 'handbooks/getting-started/install', title: 'Install Handbook', body: 'Updated handbook.',
          file: handbookPath, dir: handbooksDir, expectedEntries: ['Install.MD'], route: '/docs/getting-started/install/',
        },
      ]) {
        const res = await store.save({
          key,
          baseHash: store.byKey.get(key).baseHash,
          metadata: { title, status: 'publish', order: 0 },
          postContent: `<!-- wp:paragraph --><p>${body}</p><!-- /wp:paragraph -->`,
          ...extra,
        });
        assert.equal(res.status, 'ok');
        if (route) assert.equal(res.document.route, route);
        const disk = readFileSync(file, 'utf8');
        assert.match(disk, new RegExp(body.replace('.', '\\.')));
        if (matchExtra) assert.match(disk, matchExtra);
        assert.deepEqual(readdirSync(dir).sort(), expectedEntries);
        savedHashes.set(key, res.currentHash);
      }
      assert.equal(store.byKey.get('pages/guides/release-notes').relPath, 'pages/Guides/Release-Notes.MD');
      assert.deepEqual(readdirSync(path.join(docsDir, 'handbooks')), ['Getting-Started']);

      // External disk edit live-refresh detects change on mixed-case file without recreating lowercase path
      writeFileSync(releasePath, '---\ntitle: External Agent Title\n---\n\nAgent edited body.\n');
      const refreshed = await store.check({
        key: 'pages/guides/release-notes',
        baseHash: savedHashes.get('pages/guides/release-notes'),
        includeDocumentOnChange: true,
      });
      assert.equal(refreshed.status, 'conflict');
      assert.equal(refreshed.document?.metadata?.title, 'External Agent Title');
      assert.equal(refreshed.document?.route, '/guides/release-notes/');

      // New pages write lowercase filenames and reuse existing mixed-case folders (including synthesized Ref/)
      for (const [key, title, expectedPath, parentKey] of [
        ['pages/fresh-page', 'Fresh Page', path.join(pagesDir, 'fresh-page.md'), null],
        ['pages/guides/child-note', 'Child Note', path.join(guidesDir, 'child-note.md'), 'pages/guides/index'],
        ['pages/ref/extra', 'Extra Ref', path.join(refDir, 'extra.md'), 'pages/ref/index'],
      ]) {
        const created = await store.save({
          key,
          baseHash: null,
          metadata: { title, status: 'publish', order: 0 },
          postContent: '<!-- wp:paragraph --><p>Created.</p><!-- /wp:paragraph -->',
        });
        assert.equal(created.status, 'ok');
        if (parentKey) assert.equal(created.document.parentKey, parentKey);
        assert.equal(existsSync(expectedPath), true);
      }
      assert.deepEqual(readdirSync(pagesDir).sort(), ['Guides', 'Index.md', 'Ref', 'fresh-page.md']);

      // Deleting via canonical lowercase key unlinks the exact mixed-case .MD file
      assert.equal((await store.delete({ key: 'pages/guides/release-notes', baseHash: refreshed.currentHash })).status, 'ok');
      assert.equal(existsSync(releasePath), false);
    },
    { postTypes: { handbooks: { type: 'handbook', label: 'Handbooks', hierarchical: true, permalink: '/Docs/%path%/' } } },
  );
});
