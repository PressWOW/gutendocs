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
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../../src/config/index.js';
import { DocumentStore, rewriteSrcsetUrls, sha256Hex, writeFileAtomic } from '../../src/playground/documents.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withTempProject(fn, configOverrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-docstore-'));
  const cfg = validateConfig({ version: 1, title: 'Live Test', ...configOverrides }, { projectRoot: dir });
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

test('Cut 2: failed create never clobbers agent file; interrupted move preserves external edits; concurrent write conflicts', async () => {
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

    // 2. Concurrent external edit at save boundary returns conflict and preserves external bytes
    const origHash = store.byKey.get('pages/index').baseHash;
    writeFileSync(indexPath, '---\ntitle: Home\n---\n\nAgent edited externally.\n');
    const conflictRes = await store.save({
      key: 'pages/index',
      baseHash: origHash,
      metadata: { title: 'Home' },
      postContent: '<!-- wp:paragraph --><p>Stale human save</p><!-- /wp:paragraph -->',
    });
    assert.equal(conflictRes.status, 'conflict');
    assert.match(readFileSync(indexPath, 'utf8'), /Agent edited externally\./);

    // 3. Interrupted move journal: if agent modified src after dst was written, recovery preserves BOTH files
    const srcPath = path.join(cfg.paths.docs, 'pages', 'old-name.md');
    const dstPath = path.join(cfg.paths.docs, 'pages', 'new-name.md');
    writeFileSync(srcPath, '---\ntitle: Agent Modified Src\n---\n\nKeep me.\n');
    writeFileSync(dstPath, '---\ntitle: Moved Dst\n---\n\nMoved.\n');
    mkdirSync(path.join(dir, '.gutendocs'), { recursive: true });
    writeFileSync(
      path.join(dir, '.gutendocs', 'move-journal.json'),
      JSON.stringify({ srcAbs: srcPath, dstAbs: dstPath, srcHash: '0'.repeat(64), dstHash: sha256Hex(readFileSync(dstPath)) }),
    );
    const recoveredStore = new DocumentStore({ config: cfg });
    recoveredStore.initialize();
    assert.equal(existsSync(srcPath), true, 'externally modified src must NOT be unlinked by journal recovery');
    assert.equal(existsSync(dstPath), true);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'move-journal.json')), false);

    // 4. Interrupted move journal where src is STILL untouched matching srcHash cleans up src safely
    writeFileSync(
      path.join(dir, '.gutendocs', 'move-journal.json'),
      JSON.stringify({ srcAbs: srcPath, dstAbs: dstPath, srcHash: sha256Hex(readFileSync(srcPath)), dstHash: sha256Hex(readFileSync(dstPath)) }),
    );
    const cleanRecovery = new DocumentStore({ config: cfg });
    cleanRecovery.initialize();
    assert.equal(existsSync(srcPath), false, 'unmodified src after confirmed dst write is cleaned up');
    assert.equal(existsSync(dstPath), true);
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
    const check1 = await store.check({ key: 'pages/nested/media', baseHash: moved.currentHash });
    assert.equal(check1.status, 'ok');
    assert.ok(check1.mediaStamp, 'referenced image must produce mediaStamp');
    assert.equal(rescanCalls, 0);

    writeFileSync(path.join(cfg.paths.docs, 'pages', 'assets', 'hero-1x.png'), '1x-updated-bytes');
    const check2 = await store.check({ key: 'pages/nested/media', baseHash: moved.currentHash });
    assert.notEqual(check2.mediaStamp, check1.mediaStamp, 'replaced image must change mediaStamp');

    writeFileSync(
      path.join(cfg.paths.docs, 'pages', 'nested', 'media.md'),
      movedMd.replace('title: Media', 'title: Media Single Parse'),
    );
    const check3 = await store.check({
      key: 'pages/nested/media',
      baseHash: moved.currentHash,
      includeDocumentOnChange: true,
    });
    assert.equal(check3.status, 'conflict');
    assert.equal(check3.document.metadata.title, 'Media Single Parse');
    assert.equal(rescanCalls, 0, 'single-page check must never run a project-wide rescan');

    // Removing explicit parent on disk re-infers parent cleanly on single-page check
    const childPath = path.join(cfg.paths.docs, 'pages', 'child.md');
    writeFileSync(path.join(cfg.paths.docs, 'pages', 'index.md'), '---\ntitle: Home\n---\n');
    writeFileSync(path.join(cfg.paths.docs, 'pages', 'other.md'), '---\ntitle: Other\n---\n');
    writeFileSync(childPath, '---\ntitle: Child\nparent: other\n---\n\nHi.\n');
    store.rescan();
    const childOrig = store.byKey.get('pages/child');
    assert.equal(childOrig.parentKey, 'pages/other');
    writeFileSync(childPath, '---\ntitle: Child\n---\n\nHi.\n');
    const childCheck = await store.check({
      key: 'pages/child',
      baseHash: childOrig.baseHash,
      includeDocumentOnChange: true,
    });
    assert.equal(childCheck.status, 'conflict');
    assert.equal(childCheck.document.parentKey, 'pages/index');
  });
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

    // Default coreThemesDir should auto-resolve to .gutendocs/wordpress/core/wp-content/themes
    const store = new DocumentStore({ config: cfg, bundledThemeDir: path.join(REPO_ROOT, 'src', 'theme') });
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
