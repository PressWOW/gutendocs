import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { runCli } from '../../src/cli/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

async function runScaffold(args, cwd) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    cwd,
    stdout: { write(c) { stdout += String(c); } },
    stderr: { write(c) { stderr += String(c); } },
  });
  return { code, stdout, stderr };
}

function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (entry.isFile()) acc.push(rel);
  }
  return acc.sort();
}

function assertPhpLint(filePath) {
  const out = execFileSync('php', ['-l', filePath], { encoding: 'utf8' });
  assert.match(out, /No syntax errors detected/, `php -l failed for ${filePath}:\n${out}`);
}

test('gutendocs scaffold block generates valid auto-discovered starter files, honors custom paths.blocks, and never touches gutendocs.json', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-scaffold-block-'));
  try {
    // 1. Default blocks/ without gutendocs.json
    const defaultProj = path.join(root, 'default-proj');
    mkdirSync(defaultProj, { recursive: true });
    const res1 = await runScaffold(['scaffold', 'block', 'feature-box'], defaultProj);
    assert.equal(res1.code, 0);
    assert.equal(res1.stderr, '');
    assert.equal(existsSync(path.join(defaultProj, 'gutendocs.json')), false, 'scaffold must not create gutendocs.json');

    const blockDir = path.join(defaultProj, 'blocks', 'feature-box');
    assert.deepEqual(listFilesRecursive(blockDir), ['block.json', 'editor.js', 'render.php', 'style.css']);

    const manifest = JSON.parse(readFileSync(path.join(blockDir, 'block.json'), 'utf8'));
    assert.equal(manifest.apiVersion, 3);
    assert.equal(manifest.name, 'site/feature-box');
    assert.equal(manifest.title, 'Feature Box');
    assert.equal(manifest.category, 'text');
    assert.deepEqual(manifest.attributes, { title: { type: 'string', default: '' } });
    assert.deepEqual(manifest.gutendocs, { directive: 'feature-box' });
    for (const omitted of ['$schema', 'render', 'editorScript', 'style', 'viewScript']) {
      assert.equal(Object.hasOwn(manifest, omitted), false, `block.json must omit ${omitted}`);
    }

    const renderPhpPath = path.join(blockDir, 'render.php');
    assertPhpLint(renderPhpPath);
    const renderPhp = readFileSync(renderPhpPath, 'utf8');
    for (const token of [/ABSPATH/, /get_block_wrapper_attributes/, /esc_html/, /\$content/]) {
      assert.match(renderPhp, token);
    }

    assert.doesNotThrow(() => new Function(readFileSync(path.join(blockDir, 'editor.js'), 'utf8')));
    assert.match(readFileSync(path.join(blockDir, 'style.css'), 'utf8'), /\.wp-block-site-feature-box\b/);

    // discoverBlocks auto-discovers assets + directive, and Markdown round-trips byte-for-byte
    const registry = discoverBlocks({ blocks: path.join(defaultProj, 'blocks') });
    const discovered = registry.blocks.get('site/feature-box');
    assert.equal(discovered?.metadata.render, 'file:./render.php');
    assert.equal(discovered?.metadata.editorScript, 'file:./editor.js');
    assert.equal(discovered?.metadata.style, 'file:./style.css');

    const md = '---\ntitle: Demo\n---\n\n:::feature-box[Highlights]\nWorks before Gutenberg.\n:::\n';
    const doc = parseDocument(Buffer.from(md), { path: 'docs/pages/demo.md', ...registry });
    assert.equal(serializeDocument(doc).toString(), md);
    assert.equal(doc.tree.children.find((child) => child.name === 'site/feature-box')?.attrs?.title, 'Highlights');

    // 2. Custom paths.blocks leaves gutendocs.json byte-for-byte untouched
    const customProj = path.join(root, 'custom-proj');
    mkdirSync(customProj, { recursive: true });
    const rawConfig = '{\n  "version": 1,\n  "siteTitle": "Custom Paths",\n  "paths": { "blocks": "ext/blocks" }\n}\n';
    const configPath = path.join(customProj, 'gutendocs.json');
    writeFileSync(configPath, rawConfig, 'utf8');

    assert.equal((await runScaffold(['scaffold', 'block', 'tip-box'], customProj)).code, 0);
    assert.equal(existsSync(path.join(customProj, 'ext', 'blocks', 'tip-box', 'block.json')), true);
    assert.equal(existsSync(path.join(customProj, 'blocks')), false);
    assert.equal(readFileSync(configPath, 'utf8'), rawConfig);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs scaffold theme supports default and custom paths.themes, coexistence, classic & block contracts, and php -l without touching gutendocs.json', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-scaffold-theme-'));
  try {
    // 1. Default themes/ without gutendocs.json
    const defaultProj = path.join(root, 'default-theme-proj');
    mkdirSync(defaultProj, { recursive: true });
    assert.equal((await runScaffold(['scaffold', 'theme', 'starter-fse', '--type=block'], defaultProj)).code, 0);
    assert.equal(existsSync(path.join(defaultProj, 'gutendocs.json')), false);
    assert.equal(existsSync(path.join(defaultProj, 'themes', 'starter-fse', 'theme.json')), true);

    // 2. Custom paths.themes with coexisting block and classic starters (--type=X and --type X in both orders + digit-leading slug)
    const proj = path.join(root, 'proj');
    mkdirSync(proj, { recursive: true });
    const rawConfig = '{\n  "version": 1,\n  "siteTitle": "Multi Theme",\n  "paths": { "themes": "custom/themes" }\n}\n';
    const configPath = path.join(proj, 'gutendocs.json');
    writeFileSync(configPath, rawConfig, 'utf8');

    assert.equal((await runScaffold(['scaffold', 'theme', '2026-editorial', '--type=block'], proj)).code, 0);
    assert.equal((await runScaffold(['scaffold', 'theme', '--type', 'classic', 'legacy-handbook'], proj)).code, 0);
    assert.equal(readFileSync(configPath, 'utf8'), rawConfig);
    assert.equal(existsSync(path.join(proj, 'themes')), false);

    // Block theme starter: 6 PHP-free files, theme.json v3 without '>' combinators, portable wp:navigation + wp:page-list, semantic landmarks + slots
    const blockThemeDir = path.join(proj, 'custom', 'themes', '2026-editorial');
    const blockFiles = listFilesRecursive(blockThemeDir);
    assert.deepEqual(blockFiles, [
      'parts/footer.html',
      'parts/header.html',
      'style.css',
      'templates/index.html',
      'templates/singular.html',
      'theme.json',
    ]);
    assert.equal(blockFiles.some((f) => f.endsWith('.php')), false);

    const themeJson = JSON.parse(readFileSync(path.join(blockThemeDir, 'theme.json'), 'utf8'));
    assert.equal(themeJson.version, 3);
    assert.equal(String(themeJson.styles?.css ?? '').includes('>'), false, 'theme.json styles.css must not use > child combinators');

    const headerHtml = readFileSync(path.join(blockThemeDir, 'parts', 'header.html'), 'utf8');
    assert.match(headerHtml, /wp:navigation/);
    assert.match(headerHtml, /wp:page-list/);
    assert.doesNotMatch(headerHtml, /"ref"\s*:/);
    assert.match(headerHtml, /data-gutendocs="search"/);

    const singularHtml = readFileSync(path.join(blockThemeDir, 'templates', 'singular.html'), 'utf8');
    assert.match(singularHtml, /<main\b[\s\S]*<article\b[\s\S]*data-gutendocs="toc"/);

    // Classic theme starter: 3 files, php -l passes, hooks + slots + zero forbidden static endpoints
    const classicThemeDir = path.join(proj, 'custom', 'themes', 'legacy-handbook');
    assert.deepEqual(listFilesRecursive(classicThemeDir), ['functions.php', 'index.php', 'style.css']);
    assertPhpLint(path.join(classicThemeDir, 'functions.php'));
    assertPhpLint(path.join(classicThemeDir, 'index.php'));

    const functionsPhp = readFileSync(path.join(classicThemeDir, 'functions.php'), 'utf8');
    for (const support of ['title-tag', 'post-thumbnails', 'wp-block-styles', 'editor-styles']) {
      assert.match(functionsPhp, new RegExp(support));
    }
    const indexPhp = readFileSync(path.join(classicThemeDir, 'index.php'), 'utf8');
    for (const token of [/wp_list_pages\s*\(/, /wp_head\s*\(/, /wp_footer\s*\(/, /<main\b[\s\S]*<article\b[\s\S]*entry-content/, /data-gutendocs="search"/, /data-gutendocs="toc"/]) {
      assert.match(indexPhp, token);
    }
    assert.doesNotMatch(indexPhp, /wp-comments-post\.php|wp-login\.php|xmlrpc\.php|admin-ajax\.php|\/wp-json|\?rest_route=/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs scaffold rejects invalid/reserved slugs, directive/block/handle collisions, bad CLI args, case-insensitive siblings, and symlinks for blocks and themes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-scaffold-errors-'));
  const proj = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  mkdirSync(proj, { recursive: true });
  mkdirSync(outside, { recursive: true });

  try {
    // 1. Invalid CLI args exit 1 with zero writes
    for (const badArgs of [
      ['scaffold'],
      ['scaffold', 'plugin', 'foo'],
      ['scaffold', 'block'],
      ['scaffold', 'block', 'foo', 'extra'],
      ['scaffold', 'block', '--unknown'],
      ['scaffold', 'theme'],
      ['scaffold', 'theme', 'my-theme'],
      ['scaffold', 'theme', 'my-theme', '--type=hybrid'],
      ['scaffold', 'theme', 'my-theme', '--type'],
      ['scaffold', 'theme', 'my-theme', '--type=classic', '--type=block'],
      ['scaffold', 'theme', 'my-theme', '--type=block', 'extra'],
    ]) {
      const res = await runScaffold(badArgs, proj);
      assert.equal(res.code, 1, `expected exit 1 for ${JSON.stringify(badArgs)}`);
      assert.match(res.stderr, /Error \[cli\]/);
    }
    assert.deepEqual(readdirSync(proj), [], 'invalid args must write zero files');

    // 2. Invalid and Windows-reserved slugs for block and theme
    for (const slug of ['1starts-with-digit', 'UpperCase', 'bad_slug', 'bad-', 'bad--slug', '../escape', 'con', 'prn', 'aux', 'nul', 'com1', 'lpt1']) {
      const res = await runScaffold(['scaffold', 'block', slug], proj);
      assert.equal(res.code, 1, `expected exit 1 for block slug "${slug}"`);
      assert.match(res.stderr, /Error \[scaffold\]/);
    }
    for (const slug of ['gutendocs', 'UpperCase', 'bad_theme', 'bad-', 'bad--theme', '../escape', 'con', 'nul', 'lpt1']) {
      const res = await runScaffold(['scaffold', 'theme', slug, '--type=block'], proj);
      assert.equal(res.code, 1, `expected exit 1 for theme slug "${slug}"`);
      assert.match(res.stderr, /Error \[scaffold\]/);
    }

    // 3. Reserved core layout and built-in documentation directive slugs rejected for block
    for (const reserved of ['group', 'columns', 'column', 'buttons', 'button', 'note', 'tip', 'warning', 'danger', 'tabs', 'tab', 'steps', 'cards', 'card', 'since']) {
      const res = await runScaffold(['scaffold', 'block', reserved], proj);
      assert.equal(res.code, 1, `expected reserved directive "${reserved}" to be rejected`);
      assert.match(res.stderr, /already reserved or registered/);
    }
    assert.equal(existsSync(path.join(proj, 'blocks')), false);

    // 4. Local directive, block name, and WordPress asset handle collisions
    mkdirSync(path.join(proj, 'blocks', 'custom-alias'), { recursive: true });
    writeFileSync(
      path.join(proj, 'blocks', 'custom-alias', 'block.json'),
      JSON.stringify({ apiVersion: 3, name: 'site-foo/bar', title: 'Custom Alias', category: 'text', gutendocs: { directive: 'taken-dir' } }),
      'utf8',
    );
    mkdirSync(path.join(proj, 'blocks', 'other-folder'), { recursive: true });
    writeFileSync(
      path.join(proj, 'blocks', 'other-folder', 'block.json'),
      JSON.stringify({ apiVersion: 3, name: 'site/claimed-name', title: 'Claimed', category: 'text' }),
      'utf8',
    );

    for (const [slug, pattern] of [
      ['taken-dir', /already reserved or registered/],
      ['claimed-name', /already registered/],
      ['foo-bar', /collides with WordPress asset handle/],
    ]) {
      const res = await runScaffold(['scaffold', 'block', slug], proj);
      assert.equal(res.code, 1, `expected collision rejection for "${slug}"`);
      assert.match(res.stderr, pattern);
      assert.equal(existsSync(path.join(proj, 'blocks', slug)), false);
    }

    // 5. Existing dir, file blocker, case-insensitive sibling, and symlinked target/parent refused for BOTH block and theme
    for (const [kind, dirName, extraArgs] of [['block', 'blocks', []], ['theme', 'themes', ['--type=block']]]) {
      const targetProj = path.join(root, `collisions-${kind}`);
      const parentDir = path.join(targetProj, dirName);
      mkdirSync(path.join(parentDir, 'Mixed-Case'), { recursive: true });
      writeFileSync(path.join(parentDir, 'Mixed-Case', 'keep.txt'), 'original\n', 'utf8');
      writeFileSync(path.join(parentDir, 'file-blocker'), 'blocker\n', 'utf8');
      symlinkSync(outside, path.join(parentDir, 'linked-target'));

      for (const slug of ['mixed-case', 'file-blocker', 'linked-target']) {
        const res = await runScaffold(['scaffold', kind, slug, ...extraArgs], targetProj);
        assert.equal(res.code, 1, `expected ${kind} collision rejection for ${slug}`);
        assert.match(res.stderr, /Error \[scaffold\]/);
      }
      assert.equal(readFileSync(path.join(parentDir, 'Mixed-Case', 'keep.txt'), 'utf8'), 'original\n');
      assert.equal(readFileSync(path.join(parentDir, 'file-blocker'), 'utf8'), 'blocker\n');
      assert.deepEqual(readdirSync(outside), []);

      // Regular file blocking parent dir
      const fileParentProj = path.join(root, `file-parent-${kind}`);
      mkdirSync(fileParentProj, { recursive: true });
      writeFileSync(path.join(fileParentProj, dirName), 'parent is file\n', 'utf8');
      const fileParentRes = await runScaffold(['scaffold', kind, 'fresh-one', ...extraArgs], fileParentProj);
      assert.equal(fileParentRes.code, 1);
      assert.match(fileParentRes.stderr, /Error \[scaffold\]/);

      // Escaping symlinked parent dir and in-project symlinked parent dir
      const escapeProj = path.join(root, `escape-parent-${kind}`);
      mkdirSync(escapeProj, { recursive: true });
      symlinkSync(outside, path.join(escapeProj, dirName));
      const escapeRes = await runScaffold(['scaffold', kind, 'escaped-one', ...extraArgs], escapeProj);
      assert.equal(escapeRes.code, 1);
      assert.match(escapeRes.stderr, /symlink/i);
      assert.deepEqual(readdirSync(outside), []);

      const inProjSym = path.join(root, `inproj-parent-${kind}`);
      mkdirSync(path.join(inProjSym, 'real-dir'), { recursive: true });
      symlinkSync(path.join(inProjSym, 'real-dir'), path.join(inProjSym, dirName));
      const inProjRes = await runScaffold(['scaffold', kind, 'linked-one', ...extraArgs], inProjSym);
      assert.equal(inProjRes.code, 1);
      assert.match(inProjRes.stderr, /symbolic link/i);
      assert.deepEqual(readdirSync(path.join(inProjSym, 'real-dir')), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
