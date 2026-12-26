import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ConfigError,
  DEFAULT_PATHS,
  deriveTitle,
  getContentTypes,
  getSiteUrlBasePath,
  loadConfig,
  resolveBuildOutputConfig,
  resolveContainedRegularFile,
  saveConfigOverrides,
  validateConfig,
  validateOutputDestination,
} from '../../src/config/index.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-cfg-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('minimal gutendocs.json resolves all defaults', () => {
  withTempDir((dir) => {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify({ version: 1, title: 'Docs' }),
      'utf8',
    );
    const cfg = loadConfig(dir);
    const realRoot = realpathSync(dir);

    assert.equal(cfg.version, 1);
    assert.equal(cfg.title, 'Docs');
    assert.equal(cfg.wordpress, 'latest');
    assert.equal(cfg.theme, 'gutendocs');
    assert.deepEqual(cfg.postTypes, {});
    assert.equal(Object.hasOwn(cfg, 'deploy'), false);
    assert.deepEqual(cfg.relativePaths, DEFAULT_PATHS);
    assert.equal(cfg.paths.docs, path.join(realRoot, 'docs'));
    assert.equal(cfg.paths.plugins, path.join(realRoot, 'plugins'));
    assert.equal(cfg.paths.themes, path.join(realRoot, 'themes'));
    assert.equal(cfg.paths.blocks, path.join(realRoot, 'blocks'));
    assert.equal(cfg.paths.output, path.join(realRoot, 'dist'));
  });
});

test('partial and full paths overrides resolve consistently relative to gutendocs.json', () => {
  withTempDir((dir) => {
    const realRoot = realpathSync(dir);

    // Partial override: only docs changes
    const partial = validateConfig(
      { version: 1, title: 'Docs', paths: { docs: 'content/manual/' } },
      { projectRoot: dir },
    );
    assert.equal(partial.relativePaths.docs, 'content/manual');
    assert.equal(partial.relativePaths.plugins, 'plugins');
    assert.equal(partial.relativePaths.themes, 'themes');
    assert.equal(partial.relativePaths.blocks, 'blocks');
    assert.equal(partial.relativePaths.output, 'dist');
    assert.equal(partial.paths.docs, path.join(realRoot, 'content', 'manual'));

    // Full override
    const full = validateConfig(
      {
        version: 1,
        title: 'Docs',
        wordpress: '6.8.1',
        theme: 'custom-theme',
        paths: {
          docs: 'content/docs',
          plugins: 'wp/plugins',
          themes: 'wp/themes',
          blocks: 'ext/blocks',
          output: 'build/site',
        },
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      { projectRoot: dir },
    );

    assert.equal(full.wordpress, '6.8.1');
    assert.equal(full.theme, 'custom-theme');
    assert.equal(full.paths.docs, path.join(realRoot, 'content', 'docs'));
    assert.equal(full.paths.plugins, path.join(realRoot, 'wp', 'plugins'));
    assert.equal(full.paths.themes, path.join(realRoot, 'wp', 'themes'));
    assert.equal(full.paths.blocks, path.join(realRoot, 'ext', 'blocks'));
    assert.equal(full.paths.output, path.join(realRoot, 'build', 'site'));

    const types = getContentTypes(full);
    assert.deepEqual(
      types.map((t) => t.folder),
      ['pages', 'posts', 'guides'],
    );
  });
});

test('rejects duplicate JSON keys at top-level and nested objects', () => {
  withTempDir((dir) => {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      '{"version":1,"title":"First","title":"Second"}',
      'utf8',
    );
    assert.throws(
      () => loadConfig(dir),
      (err) => err instanceof ConfigError && err.key === 'title' && /Duplicate key/i.test(err.message),
    );

    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      '{"version":1,"title":"Docs","paths":{"docs":"a","docs":"b"}}',
      'utf8',
    );
    assert.throws(
      () => loadConfig(dir),
      (err) => err instanceof ConfigError && err.key === 'paths.docs' && /Duplicate key/i.test(err.message),
    );
  });
});

test('rejects unknown keys, invalid types, unsupported versions, and reserved names', () => {
  withTempDir((dir) => {
    assert.throws(
      () => validateConfig({ version: 2, title: 'Docs' }, { projectRoot: dir }),
      (err) => err instanceof ConfigError && err.key === 'version',
    );
    assert.throws(
      () => validateConfig({ version: 1, title: '   ' }, { projectRoot: dir }),
      (err) => err instanceof ConfigError && err.key === 'title',
    );
    assert.throws(
      () => validateConfig({ version: 1, title: 'Docs', extra: true }, { projectRoot: dir }),
      (err) => err instanceof ConfigError && err.key === 'extra',
    );
    assert.throws(
      () => validateConfig({ version: 1, title: 'Docs', wordpress: 'nightly' }, { projectRoot: dir }),
      (err) => err instanceof ConfigError && err.key === 'wordpress',
    );
    assert.throws(
      () => validateConfig({ version: 1, title: 'Docs', paths: { extra: 'foo' } }, { projectRoot: dir }),
      (err) => err instanceof ConfigError && err.key === 'paths.extra',
    );
    for (const badTheme of ['Bad Theme!', '../escape', 'UPPERCASE', '.hidden', '', '   ', 'foo/bar']) {
      assert.throws(
        () => validateConfig({ version: 1, title: 'Docs', theme: badTheme }, { projectRoot: dir }),
        (err) =>
          err instanceof ConfigError &&
          err.key === 'theme' &&
          /stock WordPress theme/i.test(err.hint),
        `Expected invalid theme ${JSON.stringify(badTheme)} to be rejected`,
      );
    }
    for (const validTheme of ['twentytwentyfive', 'twentytwentyfour', 'my-custom-theme-2']) {
      const stockThemeCfg = validateConfig(
        { version: 1, title: 'Docs', theme: validTheme },
        { projectRoot: dir },
      );
      assert.equal(stockThemeCfg.theme, validTheme);
    }

    // Reserved folder names & WP post types
    for (const reserved of ['pages', 'page', 'posts', 'post']) {
      assert.throws(
        () =>
          validateConfig(
            {
              version: 1,
              title: 'Docs',
              postTypes: { [reserved]: { type: 'custom_x', label: 'X' } },
            },
            { projectRoot: dir },
          ),
        (err) => err instanceof ConfigError && err.key === `postTypes.${reserved}`,
      );
      assert.throws(
        () =>
          validateConfig(
            {
              version: 1,
              title: 'Docs',
              postTypes: { custom: { type: reserved, label: 'X' } },
            },
            { projectRoot: dir },
          ),
        (err) => err instanceof ConfigError && err.key === 'postTypes.custom.type',
      );
    }

    // Duplicate WP post type across folders
    assert.throws(
      () =>
        validateConfig(
          {
            version: 1,
            title: 'Docs',
            postTypes: {
              guides: { type: 'doc_item', label: 'Guides' },
              manuals: { type: 'doc_item', label: 'Manuals' },
            },
          },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && err.key === 'postTypes.manuals.type',
    );
  });
});

test('rejects absolute, drive-qualified, UNC, traversal, root, and reserved directory paths', () => {
  withTempDir((dir) => {
    const badPaths = [
      '/etc/docs',
      'C:\\docs',
      'C:/docs',
      'c:docs',
      '\\\\server\\share\\docs',
      '//server/share/docs',
      '../outside',
      'docs/../../outside',
      '.',
      './',
      '',
      '   ',
      'docs//nested',
      'docs\\nested',
      '.git',
      '.git/docs',
      '.gutendocs',
      '.gutendocs/cache',
    ];

    for (const bad of badPaths) {
      assert.throws(
        () => validateConfig({ version: 1, title: 'Docs', paths: { docs: bad } }, { projectRoot: dir }),
        (err) => err instanceof ConfigError && err.key === 'paths.docs',
        `Expected paths.docs="${bad}" to be rejected`,
      );
    }
  });
});

test('rejects symlink escapes through existing parents even when leaf directory does not exist yet', () => {
  withTempDir((projectDir) => {
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-outside-'));
    try {
      symlinkSync(outsideDir, path.join(projectDir, 'escaped-parent'));

      assert.throws(
        () =>
          validateConfig(
            {
              version: 1,
              title: 'Docs',
              paths: { docs: 'escaped-parent/not-created-yet' },
            },
            { projectRoot: projectDir },
          ),
        (err) =>
          err instanceof ConfigError &&
          err.key === 'paths.docs' &&
          /escapes the project root/i.test(err.message),
      );

      // Dangling symlink pointing to a nonexistent path outside projectRoot must ALSO be rejected
      symlinkSync(path.join(outsideDir, 'does-not-exist-yet'), path.join(projectDir, 'dangling-escape'));
      assert.throws(
        () =>
          validateConfig(
            {
              version: 1,
              title: 'Docs',
              paths: { docs: 'dangling-escape/docs' },
            },
            { projectRoot: projectDir },
          ),
        (err) =>
          err instanceof ConfigError &&
          err.key === 'paths.docs' &&
          /escapes the project root/i.test(err.message),
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('rejects __proto__ keys in JSON without mutating prototypes or bypassing unknown-key checks', () => {
  withTempDir((dir) => {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      '{"version":1,"title":"Docs","__proto__":{"polluted":true}}',
      'utf8',
    );
    assert.throws(
      () => loadConfig(dir),
      (err) => err instanceof ConfigError && err.key === '__proto__' && /Unknown configuration key/i.test(err.message),
    );
    assert.equal(({}).polluted, undefined);

    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      '{"version":1,"title":"Docs","paths":{"__proto__":{"docs":"x"}}}',
      'utf8',
    );
    assert.throws(
      () => loadConfig(dir),
      (err) => err instanceof ConfigError && err.key === 'paths.__proto__',
    );
  });
});

test('rejects case-folded collisions and output overlap in both directions', () => {
  withTempDir((dir) => {
    // Case-folded collision
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { docs: 'Content', plugins: 'content' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && /collision/i.test(err.message),
    );

    // Output equal to input
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { output: 'docs' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && err.key === 'paths.output',
    );

    // Output inside input
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { output: 'docs/generated' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && err.key === 'paths.output',
    );

    // Output containing input
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { docs: 'site/docs', output: 'site' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && err.key === 'paths.output',
    );

    // Symlink inside project aliasing output to docs
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    symlinkSync(path.join(dir, 'docs'), path.join(dir, 'alias-out'));
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { output: 'alias-out' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && /symbolic link|collision|overlaps/i.test(err.message),
    );
  });
});

test('GD-55: rejects deploy in gutendocs.json via ordinary unknown-key validation', () => {
  withTempDir((dir) => {
    for (const raw of [
      { version: 1, title: 'Docs', deploy: null },
      { version: 1, title: 'Docs', deploy: {} },
      { version: 1, title: 'Docs', deploy: { live: { plugin: 'rsync', options: { host: 'x', path: '/y' } } } },
    ]) {
      assert.throws(
        () => validateConfig(raw, { projectRoot: dir }),
        (err) =>
          err instanceof ConfigError &&
          err.key === 'deploy' &&
          err.code === 'config-invalid' &&
          /Unknown configuration key "deploy"/.test(err.message),
        `Expected ordinary unknown-key rejection for ${JSON.stringify(raw)}`,
      );
    }
  });
});

test('GD-55: paths.output and resolveBuildOutputConfig support external dedicated folders and reject unsafe targets', () => {
  withTempDir((outer) => {
    const projectDir = path.join(outer, 'project');
    mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
    mkdirSync(path.join(projectDir, 'static'), { recursive: true });
    const realOuter = realpathSync(outer);
    const realProject = realpathSync(projectDir);

    // Relative sibling and native absolute path outside project root are valid
    const relExt = validateConfig(
      { version: 1, title: 'Docs', paths: { output: '../site' } },
      { projectRoot: projectDir },
    );
    assert.equal(relExt.paths.output, path.join(realOuter, 'site'));
    assert.equal(relExt.relativePaths.output, '../site');

    const absTarget = path.join(realOuter, 'abs-export');
    const absExt = validateConfig(
      { version: 1, title: 'Docs', paths: { output: absTarget } },
      { projectRoot: projectDir },
    );
    assert.equal(absExt.paths.output, absTarget);
    assert.equal(absExt.relativePaths.output, absTarget);

    // CLI override produces a run-local config (both in-project subdir and external sibling) without mutating base config or disk
    const baseCfg = loadConfig(projectDir);
    const inProject = resolveBuildOutputConfig(baseCfg, 'custom-sub');
    assert.equal(inProject.paths.output, path.join(realProject, 'custom-sub'));
    assert.equal(inProject.relativePaths.output, 'custom-sub');
    const overridden = resolveBuildOutputConfig(baseCfg, '../one-off-site');
    assert.equal(overridden.paths.output, path.join(realOuter, 'one-off-site'));
    assert.equal(overridden.relativePaths.output, '../one-off-site');
    assert.equal(baseCfg.paths.output, path.join(realProject, 'dist'));
    assert.equal(existsSync(path.join(projectDir, 'gutendocs.json')), false);

    // Reject nesting in both directions between distinct selected and alternate outputs
    assert.throws(
      () => resolveBuildOutputConfig(baseCfg, 'dist/nested'),
      (err) => err instanceof ConfigError && err.key === '--output',
    );
    assert.throws(
      () => resolveBuildOutputConfig(relExt, '../site/nested'),
      (err) => err instanceof ConfigError && err.key === '--output',
    );
    const nestedCfg = validateConfig(
      { version: 1, title: 'Docs', paths: { output: '../parent/site' } },
      { projectRoot: projectDir },
    );
    assert.throws(
      () => resolveBuildOutputConfig(nestedCfg, '../parent'),
      (err) => err instanceof ConfigError && err.key === '--output',
    );
    // Exact same destination as configured output is allowed
    assert.equal(resolveBuildOutputConfig(relExt, '../site').paths.output, relExt.paths.output);

    // Reject filesystem root, home & ancestors, project root & ancestors, .git, .gutendocs, symlinks (live & dangling), non-dirs, inputs
    const fileAsOut = path.join(realOuter, 'plain-file');
    writeFileSync(fileAsOut, 'hi', 'utf8');
    const danglingLink = path.join(realOuter, 'dangling-out');
    symlinkSync(path.join(realOuter, 'does-not-exist'), danglingLink);
    const realTargetDir = path.join(realOuter, 'real-dir');
    mkdirSync(realTargetDir, { recursive: true });
    const liveLink = path.join(realOuter, 'live-out-link');
    symlinkSync(realTargetDir, liveLink);
    const fakeHome = path.join(realOuter, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });

    const forbiddenTargets = [
      '/',
      '.',
      '..',
      realProject,
      realOuter,
      fakeHome,
      path.dirname(fakeHome),
      '.git',
      '.git/site',
      '.gutendocs',
      '.gutendocs/site',
      '../.git/out',
      '../.GUTENDOCS/out',
      'docs',
      'docs/sub',
      'DOCS',
      'plugins',
      'plugins/sub',
      'PLUGINS',
      'themes',
      'themes/sub',
      'THEMES',
      'blocks',
      'blocks/sub',
      'BLOCKS',
      'static',
      'static/sub',
      fileAsOut,
      path.join(fileAsOut, 'child'),
      danglingLink,
      path.join(danglingLink, 'child'),
      liveLink,
      path.join(liveLink, 'child'),
      '',
      '   ',
    ];
    for (const bad of forbiddenTargets) {
      assert.throws(
        () =>
          validateOutputDestination(bad, {
            projectRoot: projectDir,
            paths: baseCfg.paths,
            key: 'paths.output',
            env: { HOME: fakeHome },
          }),
        ConfigError,
        `Expected unsafe output target ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });
});

test('deriveTitle, on-demand loadConfig without gutendocs.json, and symlink rejection', () => {
  assert.equal(deriveTitle('/tmp/my-cool_docs'), 'My Cool Docs');
  assert.equal(deriveTitle('/'), 'Docs');

  withTempDir((dir) => {
    const projectDir = path.join(dir, 'sample-handbook');
    mkdirSync(projectDir, { recursive: true });
    const cfg = loadConfig(projectDir);
    assert.equal(cfg.configExists, false);
    assert.equal(cfg.version, 1);
    assert.equal(cfg.title, 'Sample Handbook');
    assert.equal(cfg.theme, 'gutendocs');
    assert.equal(cfg.wordpress, 'latest');
    assert.equal(existsSync(path.join(projectDir, 'gutendocs.json')), false);

    // Reject symlink gutendocs.json
    const outside = path.join(dir, 'external.json');
    writeFileSync(outside, JSON.stringify({ version: 1, title: 'External' }), 'utf8');
    symlinkSync(outside, path.join(projectDir, 'gutendocs.json'));
    assert.throws(
      () => loadConfig(projectDir),
      (err) => err instanceof ConfigError && /symbolic link/i.test(err.message),
    );
  });
});

test('saveConfigOverrides handles no-op, minimal first create, nested merges, deletions, invalid input, and byte-identical untouched files', () => {
  withTempDir((dir) => {
    const projectDir = path.join(dir, 'my-site');
    mkdirSync(projectDir, { recursive: true });
    const configPath = path.join(projectDir, 'gutendocs.json');

    // No-op on absent file creates nothing
    const noop1 = saveConfigOverrides(projectDir, {});
    assert.equal(noop1.configExists, false);
    assert.equal(existsSync(configPath), false);

    const noop2 = saveConfigOverrides(projectDir, {
      title: 'My Site',
      theme: 'gutendocs',
      wordpress: 'latest',
      paths: { docs: 'docs' },
    });
    assert.equal(noop2.configExists, false);
    assert.equal(existsSync(configPath), false);

    // Invalid input does not create file
    assert.throws(() => saveConfigOverrides(projectDir, null), ConfigError);
    assert.throws(() => saveConfigOverrides(projectDir, { unknownKey: true }), ConfigError);
    assert.throws(() => saveConfigOverrides(projectDir, { paths: { docs: '../escape' } }), ConfigError);
    assert.equal(existsSync(configPath), false);

    // First creation writes only version, title, and non-default overrides
    const created = saveConfigOverrides(projectDir, {
      theme: 'twentytwentyfive',
      wordpress: 'latest',
      paths: { docs: 'content', output: 'dist' },
    });
    assert.equal(created.configExists, true);
    assert.equal(created.theme, 'twentytwentyfive');
    assert.equal(created.relativePaths.docs, 'content');
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), {
      version: 1,
      title: 'My Site',
      theme: 'twentytwentyfive',
      paths: { docs: 'content' },
    });

    // Byte-identical untouched file on no-op even with custom formatting
    const customFormatted = '{\n    "version": 1,\n    "title": "My Site",\n    "theme": "twentytwentyfive",\n    "defaults": { "feed": false }\n}\n';
    writeFileSync(configPath, customFormatted, 'utf8');
    const unchanged = saveConfigOverrides(projectDir, { defaults: { feed: false } });
    assert.equal(unchanged.configExists, true);
    assert.equal(readFileSync(configPath, 'utf8'), customFormatted);

    // Nested merge preserves untouched keys and undefined deletes optional leaves
    const updated = saveConfigOverrides(projectDir, {
      defaults: { seo: { noindex: true } },
    });
    assert.equal(updated.defaults.feed, false);
    assert.equal(updated.defaults.seo.noindex, true);
    assert.equal(updated.theme, 'twentytwentyfive');

    const removed = saveConfigOverrides(projectDir, {
      defaults: { seo: { noindex: undefined }, feed: undefined },
    });
    assert.deepEqual(removed.defaults, {});
    const afterRemove = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(afterRemove.defaults, undefined);
    assert.equal(afterRemove.theme, 'twentytwentyfive');
  });
});

test('getSiteUrlBasePath accepts config, URL, and safe direct slash prefixes while rejecting unsafe prefixes', () => {
  assert.equal(getSiteUrlBasePath('/'), '/');
  assert.equal(getSiteUrlBasePath(''), '/');
  assert.equal(getSiteUrlBasePath('/manual'), '/manual/');
  assert.equal(getSiteUrlBasePath('/a/b/'), '/a/b/');
  assert.equal(getSiteUrlBasePath('https://example.org/docs'), '/docs/');
  assert.equal(getSiteUrlBasePath({ siteUrl: '/sub' }), '/sub/');

  for (const bad of [
    '/a\\b',
    '/a/../b',
    '/a/./b',
    '/a/%2f/b',
    '/a/%5c/b',
    '/a/%2e%2e/b',
    '/a/%00/b',
    '/.hidden',
    '/a/.env',
    '/a//b',
    '/a?x=1',
    '/a#top',
    '/bad\nline',
    123,
  ]) {
    assert.throws(() => getSiteUrlBasePath(bad), ConfigError, `Expected failure for ${JSON.stringify(bad)}`);
  }
});

test('resolveContainedRegularFile validates containment, rejects symlinks/escapes/missing/non-regular/forbidden', () => {
  withTempDir((dir) => {
    const root = path.join(dir, 'docs');
    const outside = path.join(dir, 'outside');
    mkdirSync(path.join(root, 'assets'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(root, 'assets', 'ok.png'), 'png');
    writeFileSync(path.join(root, 'assets', 'secret.php'), '<?php');
    writeFileSync(path.join(outside, 'leak.png'), 'leak');
    symlinkSync(path.join(outside, 'leak.png'), path.join(root, 'assets', 'sym.png'));

    const res = resolveContainedRegularFile(root, ['assets', 'ok.png'], { checkForbidden: true });
    assert.equal(res.relPosix, 'assets/ok.png');
    assert.equal(res.absPath, realpathSync(path.join(root, 'assets', 'ok.png')));

    assert.throws(
      () => resolveContainedRegularFile(root, ['assets', 'missing.png']),
      (e) => e instanceof ConfigError && e.code === 'missing-asset',
    );
    assert.throws(
      () => resolveContainedRegularFile(root, ['assets', 'sym.png']),
      (e) => e instanceof ConfigError && e.code === 'unsafe-asset',
    );
    assert.throws(
      () => resolveContainedRegularFile(root, ['..', 'outside', 'leak.png']),
      (e) => e instanceof ConfigError && e.code === 'unsafe-asset',
    );
    assert.throws(
      () => resolveContainedRegularFile(root, ['assets']),
      (e) => e instanceof ConfigError && e.code === 'unsafe-asset',
    );
    assert.throws(
      () => resolveContainedRegularFile(root, ['assets', 'secret.php'], { checkForbidden: true }),
      (e) => e instanceof ConfigError && e.code === 'unsafe-asset',
    );
  });
});

test('wordpressStorage defaults to shared, allows project override, rejects invalid values, and omits default on save', () => {
  withTempDir((dir) => {
    const def = loadConfig(dir);
    assert.equal(def.wordpressStorage, 'shared');

    const proj = validateConfig({ version: 1, title: 'Docs', wordpressStorage: 'project' }, { projectRoot: dir });
    assert.equal(proj.wordpressStorage, 'project');

    const shared = validateConfig({ version: 1, title: 'Docs', wordpressStorage: 'shared' }, { projectRoot: dir });
    assert.equal(shared.wordpressStorage, 'shared');

    for (const bad of ['local', '/tmp/wp', '', null, 123, true]) {
      assert.throws(
        () => validateConfig({ version: 1, title: 'Docs', wordpressStorage: bad }, { projectRoot: dir }),
        (e) => e instanceof ConfigError && e.key === 'wordpressStorage',
      );
    }

    // saveConfigOverrides omits default "shared" and writes non-default "project"
    const configPath = path.join(dir, 'gutendocs.json');
    const noop = saveConfigOverrides(dir, { wordpressStorage: 'shared' });
    assert.equal(noop.configExists, false);
    assert.equal(existsSync(configPath), false);

    const saved = saveConfigOverrides(dir, { wordpressStorage: 'project' });
    assert.equal(saved.configExists, true);
    assert.equal(saved.wordpressStorage, 'project');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).wordpressStorage, 'project');
  });
});

test('buildWorkers defaults to 4, accepts 1..16, rejects invalid values, and omits default on save', () => {
  withTempDir((dir) => {
    const def = loadConfig(dir);
    assert.equal(def.buildWorkers, 4);

    for (const valid of [1, 2, 4, 8, 16]) {
      const cfg = validateConfig({ version: 1, title: 'Docs', buildWorkers: valid }, { projectRoot: dir });
      assert.equal(cfg.buildWorkers, valid);
    }

    for (const bad of [0, -1, 17, 1.5, '4', null, true, NaN, Infinity]) {
      assert.throws(
        () => validateConfig({ version: 1, title: 'Docs', buildWorkers: bad }, { projectRoot: dir }),
        (e) => e instanceof ConfigError && e.key === 'buildWorkers' && /1 to 16|1 and 16/i.test(`${e.message} ${e.hint}`),
      );
    }

    const configPath = path.join(dir, 'gutendocs.json');
    const noop = saveConfigOverrides(dir, { buildWorkers: 4 });
    assert.equal(noop.configExists, false);
    assert.equal(existsSync(configPath), false);

    const saved = saveConfigOverrides(dir, { buildWorkers: 8 });
    assert.equal(saved.configExists, true);
    assert.equal(saved.buildWorkers, 8);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).buildWorkers, 8);
  });
});
