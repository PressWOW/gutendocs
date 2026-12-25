import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ConfigError,
  DEFAULT_PATHS,
  getContentTypes,
  loadConfig,
  validateConfig,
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
    assert.deepEqual(cfg.deploy, {});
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
        deploy: {
          default: { plugin: 'folder', options: { path: '../out' } },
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

test('rejects case-folded collisions and output overlap in both directions (including deploy-plugins)', () => {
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

    // Output overlapping deploy-plugins in both directions
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { output: 'deploy-plugins' } },
          { projectRoot: dir },
        ),
      (err) => err instanceof ConfigError && err.key === 'paths.output',
    );
    assert.throws(
      () =>
        validateConfig(
          { version: 1, title: 'Docs', paths: { output: 'deploy-plugins/out' } },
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
      (err) => err instanceof ConfigError && /collision|overlaps/i.test(err.message),
    );
  });
});
