import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverBlocks } from '../../src/blocks/index.js';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import {
  checkProject,
  compareDiagnostics,
  formatCheckReport,
  formatCheckSummary,
  formatDiagnosticLine,
  sortDiagnostics,
} from '../../src/content/check.js';
import { parseDocument } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function createBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    toString() {
      return text;
    },
  };
}

async function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-check-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshotTree(rootDir, baseDir = rootDir, out = {}) {
  const entries = readdirSync(baseDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      out[rel] = 'dir';
      snapshotTree(rootDir, full, out);
    } else if (entry.isFile()) {
      const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
      out[rel] = `file:${digest}`;
    } else if (entry.isSymbolicLink()) {
      out[rel] = 'symlink';
    }
  }
  return out;
}

function writeProjectFiles(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, ...relPath.split('/'));
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
}

test('gutendocs check runs with zero disk writes, zero network calls, zero WordPress startup, and byte-identical repeat runs', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify(
        {
          version: 1,
          title: 'Clean Docs',
          postTypes: {
            guides: { type: 'guide', label: 'Guides', hierarchical: true },
          },
        },
        null,
        2,
      ),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'See [External](https://example.invalid/docs) and [Loopback](http://127.0.0.1:1/never-connect).',
        '',
        '![Logo](logo.svg)',
        '',
        ':::note[Heads up]',
        'Mixed content works cleanly.',
        ':::',
        '',
      ].join('\n'),
      'docs/pages/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>',
      'docs/pages/draft.md': '---\ntitle: Draft\nstatus: draft\n---\n\nWork in progress.\n',
      'docs/guides/install.md': '---\ntitle: Install\n---\n\n```ts title="setup.ts"\nexport const ready = true;\n```\n',
    });

    const before = snapshotTree(dir);
    const origFetch = globalThis.fetch;
    const origConnect = net.Socket.prototype.connect;
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected network fetch during gutendocs check: ${String(url)}`);
    };
    net.Socket.prototype.connect = function trappedConnect(...args) {
      throw new Error(`Unexpected socket connect during gutendocs check: ${JSON.stringify(args[0])}`);
    };

    try {
      const out1 = createBufferStream();
      const err1 = createBufferStream();
      const code1 = await runCli(['check'], { cwd: dir, stdout: out1, stderr: err1 });

      const out2 = createBufferStream();
      const err2 = createBufferStream();
      const code2 = await runCli(['check'], { cwd: dir, stdout: out2, stderr: err2 });

      assert.equal(code1, 0, err1.toString());
      assert.equal(code2, 0, err2.toString());
      assert.equal(err1.toString(), '');
      assert.equal(out1.toString(), 'Checked 3 documents. 0 errors, 0 warnings.\n');
      assert.equal(out1.toString(), out2.toString());
      assert.equal(err1.toString(), err2.toString());
      assert.deepEqual(snapshotTree(dir), before);
    } finally {
      globalThis.fetch = origFetch;
      net.Socket.prototype.connect = origConnect;
    }
  });
});

test('malformed gutendocs.json stops discovery cleanly with config-invalid, paths-invalid, and GD-14 ConfigError.diagnostics', async () => {
  // Missing, broken JSON, duplicate key, unknown top-level key
  const configCases = [
    { name: 'missing config', content: null, pattern: /^gutendocs\.json:1:1: error \[config-invalid\]/ },
    { name: 'invalid JSON', content: '{broken', pattern: /^gutendocs\.json:1:2: error \[config-invalid\]/ },
    {
      name: 'duplicate JSON key',
      content: '{"version":1,"title":"A","title":"B"}',
      pattern: /^gutendocs\.json:1:\d+: error \[config-invalid\]/,
    },
    {
      name: 'unknown key',
      content: JSON.stringify({ version: 1, title: 'Docs', nope: true }),
      pattern: /^gutendocs\.json:1:\d+: error \[config-invalid\]/,
    },
  ];

  for (const tc of configCases) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'docs/pages/broken.md': '---\n---\n<!-- wp:group -->\n',
      });
      if (tc.content !== null) {
        writeFileSync(path.join(dir, 'gutendocs.json'), tc.content, 'utf8');
      }
      let discoverCalled = false;
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], {
        cwd: dir,
        stdout: out,
        stderr: err,
        checkDeps: {
          discoverBlocksFn: () => {
            discoverCalled = true;
            throw new Error('discoverBlocks must not run on invalid config');
          },
        },
      });
      assert.equal(code, 1, tc.name);
      assert.equal(discoverCalled, false, tc.name);
      assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n', tc.name);
      assert.match(err.toString(), tc.pattern, tc.name);
      assert.doesNotMatch(err.toString(), /broken\.md/, tc.name);
    });
  }

  // Invalid paths -> paths-invalid, stops before discovery
  for (const rawPaths of [{ docs: '../outside' }, { output: 'docs' }]) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': JSON.stringify({ version: 1, title: 'Bad Paths', paths: rawPaths }),
        'docs/pages/broken.md': '---\n---\n',
      });
      let discoverCalled = false;
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], {
        cwd: dir,
        stdout: out,
        stderr: err,
        checkDeps: {
          discoverBlocksFn: () => {
            discoverCalled = true;
            throw new Error('discoverBlocks must not run on invalid paths');
          },
        },
      });
      assert.equal(code, 1);
      assert.equal(discoverCalled, false);
      assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n');
      assert.match(err.toString(), /^gutendocs\.json:1:\d+: error \[paths-invalid\]/);
      assert.doesNotMatch(err.toString(), /broken\.md/);
    });
  }

  // GD-14 ConfigError.diagnostics pass-through (sorted deterministically)
  await withTempDir(async (dir) => {
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], {
      cwd: dir,
      stdout: out,
      stderr: err,
      checkDeps: {
        loadConfig: () => {
          const e = new Error('Config failed');
          e.diagnostics = [
            {
              severity: 'error',
              code: 'paths-invalid',
              file: 'gutendocs.json',
              line: 9,
              column: 3,
              key: 'paths.output',
              target: 'docs',
              message: 'Output overlaps docs.',
              fix: 'Use dist.',
            },
            {
              severity: 'error',
              code: 'config-invalid',
              file: 'gutendocs.json',
              line: 3,
              column: 5,
              key: 'siteUrl',
              target: 'ftp://x',
              message: 'Invalid siteUrl.',
              fix: 'Use https://.',
            },
          ];
          throw e;
        },
      },
    });
    assert.equal(code, 1);
    assert.equal(out.toString(), 'Checked 0 documents. 2 errors, 0 warnings.\n');
    const lines = err.toString().trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^gutendocs\.json:3:5: error \[config-invalid\] target="ftp:\/\/x" Invalid siteUrl\. Fix: Use https:\/\/\.$/);
    assert.match(lines[1], /^gutendocs\.json:9:3: error \[paths-invalid\] target="docs" Output overlaps docs\. Fix: Use dist\.$/);
  });
});

test('invalid block manifest or PHP file inside blocks/ emits block-registry-invalid', async () => {
  const cases = [
    {
      name: 'bad apiVersion in block.json',
      files: {
        'gutendocs.json': JSON.stringify({ version: 1, title: 'Bad Block' }),
        'blocks/bad-block/block.json': JSON.stringify({
          apiVersion: 2,
          name: 'bad/block',
          title: 'Bad Block',
          category: 'text',
        }),
      },
      filePattern: /^blocks\/bad-block\/block\.json:1:1: error \[block-registry-invalid\]/,
    },
    {
      name: 'PHP file in blocks/',
      files: {
        'gutendocs.json': JSON.stringify({ version: 1, title: 'PHP Block' }),
        'blocks/php-block/evil.php': '<?php echo 1;\n',
      },
      filePattern: /^blocks\/php-block\/evil\.php:1:1: error \[block-registry-invalid\]/,
    },
  ];

  for (const tc of cases) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, tc.files);
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1, tc.name);
      assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n', tc.name);
      assert.match(err.toString(), tc.filePattern, tc.name);
      assert.match(err.toString(), /Fix:/, tc.name);
    });
  }
});

test('multi-file fallback collects all independent errors in deterministic UTF-8 order and honors formatting contracts', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Multi Error Site' }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nValid page.\n',
      'docs/pages/BadName.md': '---\ntitle: Bad Name\n---\n\nBody.\n',
      'docs/pages/dup.md': '---\ntitle: Dup File\n---\n\nBody.\n',
      'docs/pages/dup/index.md': '---\ntitle: Dup Index\n---\n\nBody.\n',
      'docs/pages/bad-meta.md': '---\norder: 1\n---\n\nMissing title.\n',
      'docs/pages/orphan.md': '---\ntitle: Orphan\nparent: nope\n---\n\nBody.\n',
      'docs/pages/cyc-a.md': '---\ntitle: Cycle A\nparent: cyc-b\n---\n\nBody.\n',
      'docs/pages/cyc-b.md': '---\ntitle: Cycle B\nparent: cyc-a\n---\n\nBody.\n',
      'docs/pages/bad-syntax.md': '---\ntitle: Bad Syntax\n---\n\n<!-- wp:group -->\n',
      'docs/pages/synced.md': '---\ntitle: Synced\n---\n\n<!-- wp:block {"ref":42} /-->\n',
      'docs/pages/bad-utf8.md': Buffer.from([0xff, 0xfe, 0xfd]),
    });

    const out1 = createBufferStream();
    const err1 = createBufferStream();
    const code1 = await runCli(['check'], { cwd: dir, stdout: out1, stderr: err1 });

    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli(['check'], { cwd: dir, stdout: out2, stderr: err2 });

    assert.equal(code1, 1);
    assert.equal(code2, 1);
    assert.equal(err1.toString(), err2.toString());
    assert.equal(out1.toString(), out2.toString());

    const errText = err1.toString();
    assert.ok(errText.endsWith('\n'));
    assert.doesNotMatch(errText, /\r/);

    const lines = errText.trimEnd().split('\n');
    const parsedLines = lines.map((line) => {
      const m = /^([^:]+):(\d+):(\d+): (error|warning) \[([a-z0-9-]+)\] (.*)$/.exec(line);
      assert.ok(m, `Diagnostic line must match contract format: ${line}`);
      assert.match(m[5], /^[a-z0-9-]+$/);
      assert.match(m[6], /Fix: \S/, `Diagnostic line must include Fix hint: ${line}`);
      return { file: m[1], line: Number(m[2]), column: Number(m[3]), severity: m[4], code: m[5], rest: m[6] };
    });

    // Verify deterministic file/line/column ordering (UTF-8 bytes)
    for (let i = 1; i < parsedLines.length; i += 1) {
      const prev = parsedLines[i - 1];
      const curr = parsedLines[i];
      const fileCmp = Buffer.compare(Buffer.from(prev.file, 'utf8'), Buffer.from(curr.file, 'utf8'));
      assert.ok(
        fileCmp < 0 ||
          (fileCmp === 0 && (prev.line < curr.line || (prev.line === curr.line && prev.column <= curr.column))),
        `Out of order diagnostics:\n  ${lines[i - 1]}\n  ${lines[i]}`,
      );
    }

    const byCode = (code) => parsedLines.filter((d) => d.code === code);
    assert.ok(
      byCode('metadata-invalid').some((d) => d.file === 'docs/pages/BadName.md'),
      `Expected invalid stem diagnostic for BadName.md, got:\n${errText}`,
    );
    assert.ok(
      byCode('route-conflict').some(
        (d) => d.file === 'docs/pages/dup.md' || d.file === 'docs/pages/dup/index.md',
      ),
    );
    assert.ok(byCode('metadata-invalid').some((d) => d.file === 'docs/pages/bad-meta.md'));
    assert.ok(
      byCode('parent-invalid').some((d) => d.file === 'docs/pages/orphan.md' && /target="nope"/.test(d.rest)),
    );
    assert.ok(
      byCode('parent-invalid').some(
        (d) => (d.file === 'docs/pages/cyc-a.md' || d.file === 'docs/pages/cyc-b.md') && /cycle/i.test(d.rest),
      ),
    );
    assert.ok(byCode('parse-invalid').some((d) => d.file === 'docs/pages/bad-syntax.md'));
    assert.ok(byCode('roundtrip-mismatch').some((d) => d.file === 'docs/pages/synced.md'));
    assert.ok(
      parsedLines.some((d) => d.file === 'docs/pages/bad-utf8.md' && /UTF-8/i.test(d.rest)),
      `Expected UTF-8 error for bad-utf8.md, got:\n${errText}`,
    );

    assert.match(out1.toString(), /^Checked \d+ documents\. \d+ errors, 0 warnings\.\n$/);

    // Explicit pre-GD-15 fallback path (graphApi: {}) also collects all 11 files cleanly
    const fbOut = createBufferStream();
    const fbErr = createBufferStream();
    const fbCode = await runCli(['check'], {
      cwd: dir,
      stdout: fbOut,
      stderr: fbErr,
      checkDeps: { graphApi: {} },
    });
    assert.equal(fbCode, 1);
    assert.match(fbOut.toString(), /^Checked 11 documents\. \d+ errors, 0 warnings\.\n$/);
    assert.match(fbErr.toString(), /docs\/pages\/BadName\.md:1:1: error \[route-conflict\]/);
    assert.match(fbErr.toString(), /docs\/pages\/bad-utf8\.md:1:1: error \[document-read\]/);
  });

  // Direct formatting/sorting contract tests
  const sample = [
    { severity: 'warning', code: 'alias-link', file: 'docs/pages/a.md', line: 2, column: 1, target: '/old/', message: 'Use canonical.\nLine two.', fix: 'Use /new/.\nPlease.' },
    { severity: 'error', code: 'alias-link', file: 'docs/pages/a.md', line: 2, column: 1, target: '/old/', message: 'Error first.', fix: 'Fix it.' },
    { severity: 'error', code: 'alias-link', file: 'docs/pages/a.md', line: 2, column: 1, target: null, message: 'No target.', fix: 'Add one.' },
    { severity: 'warning', code: 'alias-link', file: 'docs/pages/a.md', line: 2, column: 1, target: '/old/', message: 'Use canonical.\nLine two.', fix: 'Use /new/.\nPlease.' },
    { severity: 'error', code: 'broken-link', file: 'docs/pages/B.md', line: 1, column: 1, target: 'gutendocs_gateway_session=supersecret', message: 'Bad #abcdefghijklmnopqrstuvwxyz123456', fix: 'Drop #zzzzzzzzzzzzzzzzzzzz' },
  ];
  const sorted = sortDiagnostics(sample);
  assert.equal(sorted.length, 4, 'exact duplicates must be deduplicated');
  assert.equal(sorted[0].file, 'docs/pages/B.md', 'uppercase ASCII B sorts before lowercase a in UTF-8');
  assert.equal(sorted[1].target, null, 'null target sorts before string target');
  assert.equal(sorted[2].severity, 'error', 'error sorts before warning');
  assert.equal(sorted[3].severity, 'warning');
  assert.equal(compareDiagnostics(sorted[2], sorted[3]) < 0, true);

  assert.equal(
    formatDiagnosticLine(sorted[1]),
    'docs/pages/a.md:2:1: error [alias-link] No target. Fix: Add one.',
  );
  assert.equal(
    formatDiagnosticLine(sorted[3]),
    'docs/pages/a.md:2:1: warning [alias-link] target="/old/" Use canonical. Line two. Fix: Use /new/. Please.',
  );
  const redactedLine = formatDiagnosticLine(sorted[0]);
  assert.doesNotMatch(redactedLine, /supersecret|abcdefghijklmnopqrstuvwxyz123456|zzzzzzzzzzzzzzzzzzzz/);
  assert.match(redactedLine, /\[REDACTED\]/);

  assert.equal(formatCheckSummary(1, [sorted[2]]), 'Checked 1 document. 1 error, 0 warnings.');
  assert.equal(formatCheckSummary(0, [sorted[3]]), 'Checked 0 documents. 0 errors, 1 warning.');
  assert.equal(
    formatCheckReport({ documentCount: 1, diagnostics: [sorted[1]] }),
    'docs/pages/a.md:2:1: error [alias-link] No target. Fix: Add one.\nChecked 1 document. 1 error, 0 warnings.\n',
  );
});

test('GD-15 shared content graph seam delegates once without double-reporting, handles warnings/errors/0-doc SEO assets, fails loudly when half-wired, and passes parsedDocument to round-trip', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Graph Seam' }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
    });
    const config = loadConfig(dir);

    // 1. Consumes validation.diagnostics ONCE (never double-reports graph.diagnostics) + full error matrix
    const sharedDiag = {
      severity: 'error',
      code: 'broken-link',
      file: 'docs/pages/index.md',
      line: 5,
      column: 1,
      target: 'missing.md',
      message: 'Missing target.',
      fix: 'Fix the link.',
    };
    const matrixDiags = [
      { severity: 'error', code: 'alias-dead-target', file: 'docs/pages/z.md', line: 3, column: 1, target: '/gone/', message: 'Dead target.', fix: 'Fix alias.' },
      { severity: 'error', code: 'alias-collision', file: 'docs/pages/y.md', line: 2, column: 1, target: '/home/', message: 'Alias collides.', fix: 'Rename alias.' },
      { severity: 'error', code: 'alias-chain', file: 'docs/pages/x.md', line: 2, column: 1, target: '/mid/', message: 'Alias chains.', fix: 'Target canonical.' },
      { severity: 'error', code: 'alias-cycle', file: 'docs/pages/w.md', line: 2, column: 1, target: '/a/', message: 'Alias cycle.', fix: 'Break cycle.' },
      { severity: 'error', code: 'missing-asset', file: 'docs/pages/m.md', line: 4, column: 1, target: './hero.png', message: 'Missing asset.', fix: 'Add hero.png.' },
      { severity: 'error', code: 'broken-anchor', file: 'docs/pages/f.md', line: 6, column: 3, target: '/guide/#nope', message: 'Missing anchor.', fix: 'Use valid ID.' },
      { severity: 'error', code: 'draft-link', file: 'docs/pages/d.md', line: 7, column: 2, target: '/draft/', message: 'Links to draft.', fix: 'Publish target.' },
      sharedDiag,
    ];
    let buildCalls = 0;
    let validateCalls = 0;
    const matrixResult = await checkProject(config, {
      graphApi: {
        buildContentGraph: async (cfg, opts) => {
          buildCalls += 1;
          assert.equal(cfg, config);
          assert.equal(opts.includeDrafts, true);
          assert.equal(opts.collectErrors, true);
          return { documents: [], diagnostics: [sharedDiag] };
        },
        validateContentGraph: async () => {
          validateCalls += 1;
          return { diagnostics: matrixDiags };
        },
      },
    });
    assert.equal(matrixResult.usedSharedGraph, true);
    assert.equal(buildCalls, 1);
    assert.equal(validateCalls, 1);
    assert.equal(matrixResult.exitCode, 1);
    assert.equal(matrixResult.diagnostics.length, matrixDiags.length, 'must not double-report graph.diagnostics');
    for (const code of [
      'broken-link',
      'draft-link',
      'broken-anchor',
      'missing-asset',
      'alias-cycle',
      'alias-chain',
      'alias-collision',
      'alias-dead-target',
    ]) {
      assert.equal(matrixResult.diagnostics.filter((d) => d.code === code).length, 1, `expected single ${code}`);
    }

    // 2. Config-level SEO image error with 0 documents
    const zeroDocOut = createBufferStream();
    const zeroDocErr = createBufferStream();
    const zeroDocCode = await runCli(['check'], {
      cwd: dir,
      stdout: zeroDocOut,
      stderr: zeroDocErr,
      checkDeps: {
        graphApi: {
          buildContentGraph: async () => ({ documents: [], diagnostics: [] }),
          validateContentGraph: async () => ({
            diagnostics: [
              {
                severity: 'error',
                code: 'missing-asset',
                file: 'gutendocs.json',
                line: 1,
                column: 1,
                key: 'defaults.seo.image',
                target: 'assets/social.png',
                message: 'Configured SEO image not found.',
                fix: 'Add docs/assets/social.png.',
              },
            ],
          }),
        },
      },
    });
    assert.equal(zeroDocCode, 1);
    assert.equal(zeroDocOut.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n');
    assert.match(zeroDocErr.toString(), /^gutendocs\.json:1:1: error \[missing-asset\] target="assets\/social\.png"/);

    // 3. Warnings only (alias-link + unverified-dynamic-target) -> stderr output, exit 0
    const warnOut = createBufferStream();
    const warnErr = createBufferStream();
    const warnCode = await runCli(['check'], {
      cwd: dir,
      stdout: warnOut,
      stderr: warnErr,
      checkDeps: {
        graphApi: {
          buildContentGraph: async () => ({ documents: [{ relPath: 'docs/pages/index.md' }], diagnostics: [] }),
          validateContentGraph: async () => ({
            diagnostics: [
              {
                severity: 'warning',
                code: 'unverified-dynamic-target',
                file: 'docs/pages/index.md',
                line: 9,
                column: 1,
                target: '/plugin-route/',
                message: 'Dynamic target cannot be verified without rendering.',
                fix: 'Run gutendocs build.',
              },
              {
                severity: 'warning',
                code: 'alias-link',
                file: 'docs/pages/index.md',
                line: 4,
                column: 1,
                target: '/legacy/',
                message: 'Link targets an alias.',
                fix: 'Use /guide/install/.',
              },
            ],
          }),
        },
      },
    });
    assert.equal(warnCode, 0);
    assert.equal(warnOut.toString(), 'Checked 1 document. 0 errors, 2 warnings.\n');
    const warnLines = warnErr.toString().trimEnd().split('\n');
    assert.equal(warnLines.length, 2);
    assert.match(warnLines[0], /^docs\/pages\/index\.md:4:1: warning \[alias-link\] target="\/legacy\/" .* Fix: Use \/guide\/install\/\.$/);
    assert.match(warnLines[1], /^docs\/pages\/index\.md:9:1: warning \[unverified-dynamic-target\] target="\/plugin-route\/"/);

    // 4. Half-wired graphApi fails explicitly instead of silently falling back
    await assert.rejects(
      () => checkProject(config, { graphApi: { buildContentGraph: async () => ({ documents: [] }) } }),
      /Incomplete GD-15 content graph API/,
    );
    await assert.rejects(
      () => checkProject(config, { graphApi: { validateContentGraph: async () => ({ diagnostics: [] }) } }),
      /Incomplete GD-15 content graph API/,
    );
    const halfErr = createBufferStream();
    const halfCode = await runCli(['check'], {
      cwd: dir,
      stdout: createBufferStream(),
      stderr: halfErr,
      checkDeps: { graphApi: { buildContentGraph: async () => ({ documents: [] }) } },
    });
    assert.equal(halfCode, 1);
    assert.match(halfErr.toString(), /Incomplete GD-15 content graph API/);

    // Throwing buildContentGraph propagates cleanly (no fallback)
    await assert.rejects(
      () =>
        checkProject(config, {
          graphApi: {
            buildContentGraph: async () => {
              throw new Error('Graph boom');
            },
            validateContentGraph: async () => ({ diagnostics: [] }),
          },
        }),
      /Graph boom/,
    );

    // 5. Single snapshot read: valid parsedDocument goes straight to round-trip, blocked file is skipped
    const registry = discoverBlocks(config.paths);
    const parseOpts = { directives: registry.directives, fencedCode: registry.fencedCode };
    const validParsed = parseDocument(Buffer.from('---\ntitle: Valid\n---\n\nClean body.\n'), {
      path: 'docs/pages/valid.md',
      ...parseOpts,
    });
    const brokenParsed = parseDocument(Buffer.from('---\ntitle: Broken\n---\n\nBody.\n'), {
      path: 'docs/pages/broken.md',
      ...parseOpts,
    });
    const syncedParsed = parseDocument(
      Buffer.from('---\ntitle: Synced\n---\n\n<!-- wp:block {"ref":42} /-->\n'),
      { path: 'docs/pages/synced.md', ...parseOpts },
    );

    const verifiedDocs = [];
    const spyRes = await checkProject(config, {
      graphApi: {
        buildContentGraph: async () => ({
          documents: [
            { relPath: 'docs/pages/valid.md', parsedDocument: validParsed },
            { relPath: 'docs/pages/broken.md', parsedDocument: brokenParsed },
            { relPath: 'docs/pages/synced.md', parsedDocument: syncedParsed },
          ],
          diagnostics: [],
        }),
        validateContentGraph: async () => ({
          diagnostics: [
            {
              severity: 'error',
              code: 'parse-invalid',
              file: 'docs/pages/broken.md',
              line: 3,
              column: 1,
              message: 'Blocked parse error.',
            },
          ],
        }),
      },
      roundTripVerifier: (doc, opts) => {
        verifiedDocs.push({ doc, file: opts.file });
        return [];
      },
    });
    assert.equal(verifiedDocs.length, 2);
    assert.strictEqual(verifiedDocs[0].doc, syncedParsed);
    assert.equal(verifiedDocs[0].file, 'docs/pages/synced.md');
    assert.strictEqual(verifiedDocs[1].doc, validParsed);
    assert.equal(verifiedDocs[1].file, 'docs/pages/valid.md');
    assert.equal(spyRes.documentCount, 3);

    // Same graph with real round-trip verifier catches synced pattern inside graph.documents
    // even when GD-15 supplies docs-relative relPath (pages/...) while diagnostics use project-relative docs/pages/...
    const docsRelSynced = parseDocument(
      Buffer.from('---\ntitle: Synced\n---\n\n<!-- wp:block {"ref":42} /-->\n'),
      { path: '<document>', ...parseOpts },
    );
    const docsRelBroken = parseDocument(Buffer.from('---\ntitle: Broken\n---\n\nBody.\n'), {
      path: '<document>',
      ...parseOpts,
    });
    const docsRelVerified = [];
    const docsRelRes = await checkProject(config, {
      graphApi: {
        buildContentGraph: async () => ({
          documents: [
            { relPath: 'pages/broken.md', parsedDocument: docsRelBroken },
            { relPath: 'pages/synced.md', parsedDocument: docsRelSynced },
          ],
          diagnostics: [],
        }),
        validateContentGraph: async () => ({
          diagnostics: [
            {
              severity: 'error',
              code: 'metadata-invalid',
              file: 'docs/pages/broken.md',
              line: 2,
              column: 1,
              message: 'Bad metadata.',
            },
          ],
        }),
      },
      roundTripVerifier: (doc, opts) => {
        docsRelVerified.push(opts.file);
        return [];
      },
    });
    assert.deepEqual(docsRelVerified, ['docs/pages/synced.md']);
    assert.equal(docsRelRes.exitCode, 1);

    const realRtRes = await checkProject(config, {
      graphApi: {
        buildContentGraph: async () => ({
          documents: [
            { relPath: 'docs/pages/valid.md', parsedDocument: validParsed },
            { relPath: 'docs/pages/synced.md', parsedDocument: syncedParsed },
          ],
          diagnostics: [],
        }),
        validateContentGraph: async () => ({ diagnostics: [] }),
      },
    });
    assert.equal(realRtRes.exitCode, 1);
    assert.ok(
      realRtRes.diagnostics.some(
        (d) => d.code === 'roundtrip-mismatch' && d.file === 'docs/pages/synced.md',
      ),
    );
  });

  // GD-14 fallback seams: validateMetadataDiagnostics(parsedDoc, config) signature + SyntaxError.diagnostics pass-through
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'GD14 Seams' }),
      'docs/pages/ok.md': '---\ntitle: OK\n---\n\nValid body.\n',
      'docs/pages/diag-err.md': '---\ntitle: Err\n---\n\nTrigger parse error.\n',
    });
    const config = loadConfig(dir);
    const metaCalls = [];
    const res = await checkProject(config, {
      graphApi: {},
      contentAdapter: {
        ...await import('../../src/content/index.js'),
        parseDocument: (buf, opts) => {
          if (opts.path === 'docs/pages/diag-err.md') {
            const err = new SyntaxError('Multiple metadata errors');
            err.diagnostics = [
              {
                severity: 'error',
                code: 'metadata-invalid',
                line: 2,
                column: 1,
                key: 'seo.title',
                target: 'seo.title',
                message: 'seo.title must be nonblank.',
                fix: 'Set a nonblank seo.title.',
              },
            ];
            throw err;
          }
          return parseDocument(buf, opts);
        },
      },
      metadataApi: {
        validateMetadataDiagnostics: (doc, cfg) => {
          metaCalls.push({ docPath: doc.path, cfg });
          return [
            {
              severity: 'warning',
              code: 'alias-link',
              line: 3,
              column: 1,
              target: '/old/',
              message: 'Metadata warning.',
              fix: 'Use canonical.',
            },
          ];
        },
      },
    });
    assert.equal(metaCalls.length, 1);
    assert.equal(metaCalls[0].docPath, 'docs/pages/ok.md');
    assert.strictEqual(metaCalls[0].cfg, config, 'validateMetadataDiagnostics must receive (parsedDoc, config)');
    assert.ok(
      res.diagnostics.some(
        (d) => d.file === 'docs/pages/diag-err.md' && d.code === 'metadata-invalid' && d.key === 'seo.title',
      ),
    );
    assert.ok(
      res.diagnostics.some(
        (d) => d.file === 'docs/pages/ok.md' && d.severity === 'warning' && d.code === 'alias-link',
      ),
    );
  });
});

test('gutendocs check CLI rejects unexpected flags/args and passes offline on both dogfooded public-docs sites', async () => {
  await withTempDir(async (dir) => {
    for (const badArgs of [['check', '--unknown'], ['check', 'extra-arg']]) {
      const err = createBufferStream();
      const code = await runCli(badArgs, { cwd: dir, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1);
      assert.match(err.toString(), /Error \[cli\]/);
      assert.match(err.toString(), /Fix: Usage: gutendocs check/);
    }
  });

  for (const siteRel of ['public-docs/docs', 'public-docs/marketing']) {
    const siteDir = path.join(REPO_ROOT, ...siteRel.split('/'));
    const before = snapshotTree(siteDir);
    const docsSnap = snapshotTree(loadConfig(siteDir).paths.docs);
    const expectedDocs = Object.entries(docsSnap).filter(
      ([rel, val]) => val.startsWith('file:') && rel.endsWith('.md'),
    ).length;
    assert.ok(expectedDocs > 0, `${siteRel} must contain .md documents`);
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: siteDir, stdout: out, stderr: err });
    assert.equal(code, 0, `${siteRel} stderr: ${err.toString()}`);
    assert.equal(err.toString(), '', siteRel);
    assert.equal(
      out.toString(),
      `Checked ${expectedDocs} ${expectedDocs === 1 ? 'document' : 'documents'}. 0 errors, 0 warnings.\n`,
      siteRel,
    );
    assert.deepEqual(snapshotTree(siteDir), before, `${siteRel} must not be mutated`);
  }

  // GD-20 built-in blocks fixture passes offline with exit 0, 0 errors, 0 warnings
  const builtinFixtureDir = path.join(REPO_ROOT, 'tests', 'fixtures', 'builtin-blocks');
  const fixtureOut = createBufferStream();
  const fixtureErr = createBufferStream();
  const fixtureCode = await runCli(['check'], {
    cwd: builtinFixtureDir,
    stdout: fixtureOut,
    stderr: fixtureErr,
  });
  assert.equal(fixtureCode, 0, fixtureErr.toString());
  assert.equal(fixtureErr.toString(), '');
  assert.match(fixtureOut.toString(), /^Checked \d+ documents?\. 0 errors, 0 warnings\.\n$/);
});

function createClueBlockFiles(sidecar) {
  return {
    'blocks/clue/block.json': JSON.stringify(
      {
        apiVersion: 3,
        name: 'my-docs/clue',
        title: 'Clue',
        category: 'text',
        editorScript: 'file:./editor.js',
        attributes: {
          title: { type: 'string' },
          tone: { type: 'string', enum: ['info', 'warn'], default: 'info' },
        },
      },
      null,
      2,
    ),
    'blocks/clue/editor.js': '// editor.js must never execute in Node during gutendocs check\nthrow new Error("editor.js executed");\n',
    'blocks/clue/gutendocs.json': JSON.stringify(sidecar, null, 2),
  };
}

test('GD-21 sidecarError diagnostics report exact clickable file path and blockName target', async () => {
  const badSidecars = [
    {
      name: 'bad render.tag',
      sidecar: { version: 1, directive: 'clue', render: { tag: 'script' } },
      detailRe: /render\.tag/,
    },
    {
      name: 'reserved data-* prefix',
      sidecar: { version: 1, directive: 'clue', render: { data: { 'gd-tone': 'tone' } } },
      detailRe: /reserved data-\* suffix prefix/,
    },
    {
      name: 'unknown sidecar key',
      sidecar: { version: 1, directive: 'clue', bogus: true },
      detailRe: /unknown gutendocs\.json key "bogus"/,
    },
  ];

  for (const tc of badSidecars) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Sidecar Test' }),
        ...createClueBlockFiles(tc.sidecar),
        'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
      });
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1, tc.name);
      assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n', tc.name);
      assert.match(
        err.toString(),
        /^blocks\/clue\/gutendocs\.json:1:1: error \[block-registry-invalid\] target="my-docs\/clue" my-docs\/clue:/,
        `${tc.name}: ${err.toString()}`,
      );
      assert.doesNotMatch(err.toString(), /gutendocs\.json \(my-docs\/clue\):/, tc.name);
      assert.match(err.toString(), tc.detailRe, tc.name);
    });
  }
});

test('GD-21 mapped local block directive and Gutenberg block comment parity across fallback and GD-15 graph paths', async () => {
  const explicitRenderSidecar = {
    version: 1,
    directive: 'clue',
    required: ['title'],
    render: {
      tag: 'aside',
      className: 'clue-box',
      text: { tag: 'strong', attribute: 'title' },
      data: { level: 'tone' },
    },
  };

  // 1. Valid directive authoring with explicit render -> exit 0, 0 warnings, editor.js never executed
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Valid' }),
      ...createClueBlockFiles(explicitRenderSidecar),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        ':::clue[Secret Hint]',
        'Compact title syntax.',
        ':::',
        '',
        ':::clue {"title":"A","tone":"info"}',
        'JSON attribute syntax.',
        ':::',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(err.toString(), '');
    assert.equal(out.toString(), 'Checked 1 document. 0 errors, 0 warnings.\n');
  });

  // 2. Invalid directive attributes -> parse-invalid at exact line (exit 1)
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Bad Directive' }),
      ...createClueBlockFiles(explicitRenderSidecar),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'Intro paragraph.',
        '',
        ':::clue {"title":"A","tone":"invalid"}',
        'Body.',
        ':::',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.match(err.toString(), /^docs\/pages\/index\.md:7:1: error \[parse-invalid\]/);
  });

  // 3. Omitted render -> single deduplicated block-default-render warning across multiple occurrences/files (exit 0);
  //    explicit "render": {} stays quiet (0 warnings)
  for (const [label, sidecar, expectWarning] of [
    ['omitted render', { version: 1, directive: 'clue', required: ['title'] }, true],
    ['explicit empty render', { version: 1, directive: 'clue', required: ['title'], render: {} }, false],
  ]) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': JSON.stringify({ version: 1, title: label }),
        ...createClueBlockFiles(sidecar),
        'docs/pages/a.md': '---\ntitle: A\n---\n\n:::clue[First]\nOne.\n:::\n\n:::clue[Second]\nTwo.\n:::\n',
        'docs/pages/b.md': '---\ntitle: B\n---\n\n:::clue[Third]\nThree.\n:::\n',
      });
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 0, `${label}: ${err.toString()}`);
      if (expectWarning) {
        assert.equal(out.toString(), 'Checked 2 documents. 0 errors, 1 warning.\n', label);
        const lines = err.toString().trimEnd().split('\n');
        assert.equal(lines.length, 1, label);
        assert.match(
          lines[0],
          /^docs\/pages\/a\.md:5:1: warning \[block-default-render\] target="my-docs\/clue" .*wp-block-my-docs-clue/,
          label,
        );
      } else {
        assert.equal(err.toString(), '', label);
        assert.equal(out.toString(), 'Checked 2 documents. 0 errors, 0 warnings.\n', label);
      }
    });
  }

  // 4. Wrapperless Gutenberg block comments: unknown attr, bad enum/type, missing required (including nested) ->
  //    block-attrs-invalid at exact source lines collecting all independent errors;
  //    raw saved wrapper HTML -> single deduplicated block-saved-wrapper warning (exit 0, no default-render)
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Comment Errors' }),
      ...createClueBlockFiles(explicitRenderSidecar),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        '<!-- wp:my-docs/clue {"title":"A","extra":true} -->',
        'Unknown attribute.',
        '<!-- /wp:my-docs/clue -->',
        '',
        '<!-- wp:my-docs/clue {"title":"A","tone":"bad"} -->',
        'Wrong enum value.',
        '<!-- /wp:my-docs/clue -->',
        '',
        ':::note[Container]',
        '<!-- wp:my-docs/clue {} /-->',
        ':::',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.equal(out.toString(), 'Checked 1 document. 3 errors, 0 warnings.\n');
    const lines = err.toString().trimEnd().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^docs\/pages\/index\.md:5:1: error \[block-attrs-invalid\] target="my-docs\/clue" unknown attribute "extra"/);
    assert.doesNotMatch(lines[0], new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(lines[0], /blocks\/clue\/block\.json/);
    assert.match(lines[1], /^docs\/pages\/index\.md:9:1: error \[block-attrs-invalid\] target="my-docs\/clue" invalid attribute "tone"/);
    assert.match(lines[2], /^docs\/pages\/index\.md:14:1: error \[block-attrs-invalid\] target="my-docs\/clue" missing required attribute "title"/);
  });

  // 5. Raw saved wrapper HTML (even when render is omitted) -> single deduplicated block-saved-wrapper warning,
  //    exit 0, NO block-default-render warning on that occurrence, and still recurses into nested children
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Saved Wrapper' }),
      ...createClueBlockFiles({ version: 1, directive: 'clue', required: ['title'] }),
      'docs/pages/a.md': [
        '---',
        'title: A',
        '---',
        '',
        '<!-- wp:my-docs/clue {"unknownOnWrapper":1} -->',
        '<aside class="custom-clue">',
        'Saved wrapper one.',
        '</aside>',
        '<!-- /wp:my-docs/clue -->',
        '',
        '<!-- wp:my-docs/clue -->',
        '<aside class="custom-clue">Saved wrapper two.</aside>',
        '<!-- /wp:my-docs/clue -->',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(out.toString(), 'Checked 1 document. 0 errors, 1 warning.\n');
    const lines = err.toString().trimEnd().split('\n');
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      /^docs\/pages\/a\.md:5:1: warning \[block-saved-wrapper\] target="my-docs\/clue" .*preserving the saved wrapper verbatim/,
    );
    assert.doesNotMatch(err.toString(), /block-default-render/);
    assert.doesNotMatch(err.toString(), /block-attrs-invalid/);
  });

  // 6. GD-15 injected graphApi path runs the exact same local mapped block checks
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Clue Graph Path' }),
      ...createClueBlockFiles({ version: 1, directive: 'clue', required: ['title'] }),
      'docs/pages/a.md': '---\ntitle: A\n---\n\n:::clue[Valid]\nUses default render.\n:::\n',
      'docs/pages/b.md': '---\ntitle: B\n---\n\n<!-- wp:my-docs/clue {} /-->\n',
    });
    const config = loadConfig(dir);
    const reg = discoverBlocks(config.paths);
    const parseOpts = { directives: reg.directives, fencedCode: reg.fencedCode };
    const docA = parseDocument(readFileSync(path.join(dir, 'docs/pages/a.md')), {
      path: 'docs/pages/a.md',
      ...parseOpts,
    });
    const docB = parseDocument(readFileSync(path.join(dir, 'docs/pages/b.md')), {
      path: 'docs/pages/b.md',
      ...parseOpts,
    });

    const res = await checkProject(config, {
      graphApi: {
        buildContentGraph: async () => ({
          documents: [
            { relPath: 'pages/b.md', parsedDocument: docB },
            { relPath: 'pages/a.md', parsedDocument: docA },
          ],
          diagnostics: [],
        }),
        validateContentGraph: async () => ({ diagnostics: [] }),
      },
    });
    assert.equal(res.usedSharedGraph, true);
    assert.equal(res.exitCode, 1);
    assert.equal(res.errorCount, 1);
    assert.equal(res.warningCount, 1);
    assert.equal(res.diagnostics[0].file, 'docs/pages/a.md');
    assert.equal(res.diagnostics[0].code, 'block-default-render');
    assert.equal(res.diagnostics[0].severity, 'warning');
    assert.equal(res.diagnostics[1].file, 'docs/pages/b.md');
    assert.equal(res.diagnostics[1].code, 'block-attrs-invalid');
    assert.equal(res.diagnostics[1].severity, 'error');
    assert.equal(res.diagnostics[1].line, 5);
  });
});

test('real merged GD-14 metadata, asset, and siteUrl integration in gutendocs check', async () => {
  // 1. Valid inherited metadata hierarchy + siteUrl subpath + featuredImage + custom postTypes
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify(
        {
          version: 1,
          title: 'GD14 Handbook',
          siteUrl: 'https://example.org/manual/',
          postTypes: {
            guides: { type: 'guide', label: 'Guides', hierarchical: true },
          },
          defaults: {
            seo: {
              noindex: false,
              image: 'assets/social.png',
            },
            feed: false,
          },
          contentTypes: {
            pages: { seo: { description: 'Product handbook' } },
            posts: { feed: true },
            guides: { feed: true, seo: { image: 'assets/guides-social.jpg' } },
          },
        },
        null,
        2,
      ),
      'docs/assets/social.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      'docs/assets/guides-social.jpg': Buffer.from([0xff, 0xd8, 0xff]),
      'docs/guides/assets/install.jpg': Buffer.from([0xff, 0xd8, 0xff]),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nInherits defaults without materializing them.\n',
      'docs/posts/release.md': '---\ntitle: Release Notes\nfeed: false\n---\n\nOverrides posts feed default.\n',
      'docs/guides/install.md': [
        '---',
        'title: Install',
        'seo:',
        '  title: Install the client',
        '  description: Set up your first project.',
        '  noindex: false',
        'featuredImage: ./assets/install.jpg',
        'feed: false',
        '---',
        '',
        'Installation guide.',
        '',
      ].join('\n'),
    });

    const before = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(err.toString(), '');
    assert.equal(out.toString(), 'Checked 3 documents. 0 errors, 0 warnings.\n');
    assert.deepEqual(snapshotTree(dir), before, 'inherited fields must never be materialized onto disk');
  });

  // 2. Entry featuredImage errors: missing-asset, unsafe-asset (traversal, symlink, non-image),
  //    AND bad featuredImage is still caught alongside another invalid frontmatter field in the same file,
  //    while asset-only errors do NOT suppress tree/parent or round-trip checks.
  await withTempDir(async (dir) => {
    const outsideImg = path.join(dir, 'outside.jpg');
    writeFileSync(outsideImg, Buffer.from([0xff, 0xd8, 0xff]));

    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'GD14 Entry Assets' }, null, 2),
      'docs/pages/not-an-image.txt': 'plain text',
      'docs/pages/missing-img.md': [
        '---',
        'title: Missing Img',
        'parent: ghost-parent',
        'featuredImage: ./missing-hero.jpg',
        '---',
        '',
        '<!-- wp:block {"ref":42} /-->',
        '',
      ].join('\n'),
      'docs/pages/escape-img.md': [
        '---',
        'title: Escape Img',
        'featuredImage: ../../outside.jpg',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
      'docs/pages/symlink-img.md': [
        '---',
        'title: Symlink Img',
        'featuredImage: ./linked.jpg',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
      'docs/pages/non-image.md': [
        '---',
        'title: Non Image',
        'featuredImage: ./not-an-image.txt',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
      'docs/pages/combined-errors.md': [
        '---',
        'title: Combined',
        'seo:',
        '  noindex: "yes"',
        'featuredImage: ./also-missing.png',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
    });
    symlinkSync(outsideImg, path.join(dir, 'docs', 'pages', 'linked.jpg'));

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    const errText = err.toString();

    // Missing featuredImage at exact line 4 AND still ran parent-invalid + roundtrip-mismatch on the same file
    assert.match(errText, /docs\/pages\/missing-img\.md:4:\d+: error \[missing-asset\] target="\.\/missing-hero\.jpg"/);
    assert.match(errText, /docs\/pages\/missing-img\.md:3:1: error \[parent-invalid\] target="ghost-parent"/);
    assert.match(errText, /docs\/pages\/missing-img\.md:7:1: error \[roundtrip-mismatch\]/);

    // Unsafe traversal, symlink, and non-image .txt at exact line 3
    assert.match(errText, /docs\/pages\/escape-img\.md:3:\d+: error \[unsafe-asset\] target="\.\.\/\.\.\/outside\.jpg"/);
    assert.match(errText, /docs\/pages\/symlink-img\.md:3:\d+: error \[unsafe-asset\] target="\.\/linked\.jpg"/);
    assert.match(errText, /docs\/pages\/non-image\.md:3:\d+: error \[unsafe-asset\] target="\.\/not-an-image\.txt"/);

    // Combined invalid frontmatter + missing featuredImage reports BOTH errors in the same file
    assert.match(errText, /docs\/pages\/combined-errors\.md:4:\d+: error \[metadata-invalid\]/);
    assert.match(errText, /docs\/pages\/combined-errors\.md:5:\d+: error \[missing-asset\] target="\.\/also-missing\.png"/);
  });

  // 3. Config-level defaults.seo.image & contentTypes.pages.seo.image errors (even with 0 docs!)
  await withTempDir(async (dir) => {
    const outsideImg = path.join(dir, 'outside-social.jpg');
    writeFileSync(outsideImg, Buffer.from([0xff, 0xd8, 0xff]));
    mkdirSync(path.join(dir, 'docs', 'assets'), { recursive: true });
    symlinkSync(outsideImg, path.join(dir, 'docs', 'assets', 'linked-outside.jpg'));

    writeProjectFiles(dir, {
      'gutendocs.json': [
        '{',
        '  "version": 1,',
        '  "title": "Bad Config Assets",',
        '  "defaults": {',
        '    "seo": {',
        '      "image": "assets/missing-default.png"',
        '    }',
        '  },',
        '  "contentTypes": {',
        '    "pages": {',
        '      "seo": {',
        '        "image": "assets/linked-outside.jpg"',
        '      }',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    });

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.equal(out.toString(), 'Checked 0 documents. 2 errors, 0 warnings.\n');
    const lines = err.toString().trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^gutendocs\.json:6:\d+: error \[missing-asset\] target="assets\/missing-default\.png"/);
    assert.match(lines[1], /^gutendocs\.json:12:\d+: error \[unsafe-asset\] target="assets\/linked-outside\.jpg"/);
  });

  // 4. Invalid siteUrl (loopback, query/fragment) stops discovery cleanly with config-invalid at exact line:col
  for (const badSiteUrl of ['http://localhost:3000/', 'https://example.org/docs/?a=1#frag']) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': [
          '{',
          '  "version": 1,',
          '  "title": "Bad SiteUrl",',
          `  "siteUrl": "${badSiteUrl}"`,
          '}',
        ].join('\n'),
        'docs/pages/broken.md': '---\n---\n<!-- wp:group -->\n',
      });
      let discoverCalled = false;
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], {
        cwd: dir,
        stdout: out,
        stderr: err,
        checkDeps: {
          discoverBlocksFn: () => {
            discoverCalled = true;
            throw new Error('discoverBlocks must not run on invalid siteUrl');
          },
        },
      });
      assert.equal(code, 1, badSiteUrl);
      assert.equal(discoverCalled, false, badSiteUrl);
      assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n', badSiteUrl);
      assert.match(err.toString(), /^gutendocs\.json:4:\d+: error \[config-invalid\]/, `${badSiteUrl}: ${err.toString()}`);
      assert.doesNotMatch(err.toString(), /broken\.md/, badSiteUrl);
    });
  }
});

test('real merged GD-15 content graph integration catches links, drafts, anchors, GD-21 block headings, media, aliases, and dynamic warnings with zero writes or network', async () => {
  const headingBlockFiles = {
    'blocks/section-box/block.json': JSON.stringify(
      {
        apiVersion: 3,
        name: 'my-docs/section-box',
        title: 'Section Box',
        category: 'text',
        editorScript: 'file:./editor.js',
        attributes: {
          title: { type: 'string' },
        },
      },
      null,
      2,
    ),
    'blocks/section-box/editor.js': 'throw new Error("editor.js must never execute");\n',
    'blocks/section-box/gutendocs.json': JSON.stringify(
      {
        version: 1,
        directive: 'section-box',
        required: ['title'],
        render: {
          tag: 'section',
          text: { tag: 'h2', attribute: 'title' },
        },
      },
      null,
      2,
    ),
  };

  // 1. Full real GD-15 error matrix (no mocked graphApi!) + valid GD-21 custom block h2 anchor passing cleanly
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'GD15 Full Graph' }, null, 2),
      ...headingBlockFiles,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'Broken md link: [Missing MD](./missing-doc.md).',
        'Broken route link: [Missing Route](/no-such-route/).',
        'Draft link: [Secret Draft](/secret-draft/).',
        'Broken anchor: [Bad Fragment](/guide/#does-not-exist).',
        'Valid GD-21 block heading anchor: [Custom Heading](/guide/#custom-block-heading).',
        'Missing media: ![Broken Image](./missing-pic.png).',
        'External skipped: [External](https://example.invalid/no-network).',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        '---',
        '',
        ':::section-box[Custom Block Heading]',
        'Content inside GD-21 custom block.',
        ':::',
        '',
      ].join('\n'),
      'docs/pages/secret-draft.md': '---\ntitle: Secret Draft\nstatus: draft\n---\n\nUnpublished.\n',
      'docs/pages/cycle-a.md': '---\ntitle: Cycle A\naliases:\n  - /cycle-b/\n---\n\nA.\n',
      'docs/pages/cycle-b.md': '---\ntitle: Cycle B\naliases:\n  - /cycle-a/\n---\n\nB.\n',
      'docs/pages/chain-mid.md': '---\ntitle: Chain Mid\naliases:\n  - /legacy-start/\n---\n\nMid.\n',
      'docs/pages/chain-end.md': '---\ntitle: Chain End\naliases:\n  - /chain-mid/\n---\n\nEnd.\n',
      'docs/pages/collide-owner.md': '---\ntitle: Collide\naliases:\n  - /guide/\n---\n\nCollides with /guide/.\n',
      'docs/pages/self-alias.md': '---\ntitle: Self\naliases:\n  - /self-alias/\n---\n\nSelf redirect.\n',
    });

    const before = snapshotTree(dir);
    const origFetch = globalThis.fetch;
    const origConnect = net.Socket.prototype.connect;
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected fetch during gutendocs check: ${String(url)}`);
    };
    net.Socket.prototype.connect = function trappedConnect(...args) {
      throw new Error(`Unexpected socket connect during gutendocs check: ${JSON.stringify(args[0])}`);
    };

    try {
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1);
      const errText = err.toString();

      assert.match(errText, /docs\/pages\/index\.md:5:\d+: error \[broken-link\] target="\.\/missing-doc\.md"/);
      assert.match(errText, /docs\/pages\/index\.md:6:\d+: error \[broken-link\] target="\/no-such-route\/"/);
      assert.match(errText, /docs\/pages\/index\.md:7:\d+: error \[draft-link\] target="\/secret-draft\/"/);
      assert.match(errText, /docs\/pages\/index\.md:8:\d+: error \[broken-anchor\] target="\/guide\/#does-not-exist"/);
      assert.doesNotMatch(errText, /custom-block-heading/, 'GD-21 custom block render.text h2 anchor must resolve cleanly');
      assert.match(errText, /docs\/pages\/index\.md:10:\d+: error \[missing-asset\] target="\.\/missing-pic\.png"/);
      assert.match(errText, /error \[alias-cycle\]/);
      assert.match(errText, /error \[alias-chain\]/);
      assert.match(errText, /docs\/pages\/collide-owner\.md:\d+:\d+: error \[alias-collision\] target="\/guide\/"/);
      assert.match(errText, /docs\/pages\/self-alias\.md:\d+:\d+: error \[alias-self\] target="\/self-alias\/"/);
      assert.deepEqual(snapshotTree(dir), before, 'real GD-15 check must perform zero disk writes');
    } finally {
      globalThis.fetch = origFetch;
      net.Socket.prototype.connect = origConnect;
    }
  });

  // 2. Warnings-only on real GD-15 (valid link through alias + dynamic-only anchor target) -> exit 0!
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'GD15 Warnings Only' }, null, 2),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'Link through alias: [Legacy Guide](/old-guide/).',
        'Link to dynamic block anchor: [Dynamic Section](/dynamic/#generated-section).',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        'aliases:',
        '  - /old-guide/',
        '---',
        '',
        'Canonical guide.',
        '',
      ].join('\n'),
      'docs/pages/dynamic.md': [
        '---',
        'title: Dynamic',
        '---',
        '',
        '<!-- wp:latest-posts /-->',
        '',
      ].join('\n'),
    });

    const before = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(out.toString(), 'Checked 3 documents. 0 errors, 2 warnings.\n');
    const errText = err.toString();
    assert.match(errText, /docs\/pages\/index\.md:5:\d+: warning \[alias-link\] target="\/old-guide\/"/);
    assert.match(errText, /docs\/pages\/index\.md:6:\d+: warning \[unverified-dynamic-target\] target="\/dynamic\/#generated-section"/);
    assert.deepEqual(snapshotTree(dir), before);
  });
});

test('GD-35 inline block.json diagnostics, conflicts, warning parity, and project paths with spaces', async () => {
  const inlineBlockFiles = (blockJson, extra = {}) => ({
    'blocks/clue/block.json': typeof blockJson === 'string' ? blockJson : JSON.stringify(blockJson, null, 2),
    'blocks/clue/editor.js': '// never executed\nthrow new Error("editor.js executed");\n',
    ...extra,
  });
  const baseBlock = {
    apiVersion: 3,
    name: 'my-docs/clue',
    title: 'Clue',
    category: 'text',
    attributes: {
      title: { type: 'string' },
      tone: { type: 'string', enum: ['info', 'warn'], default: 'info' },
    },
  };

  // 1. Inline mapping errors report blocks/clue/block.json and gutendocs.* field names
  const badInlineCases = [
    [
      'bad gutendocs.render.tag',
      { ...baseBlock, gutendocs: { version: 1, directive: 'clue', render: { tag: 'script' } } },
      /gutendocs\.render\.tag/,
    ],
    [
      'reserved gutendocs.render.data prefix',
      { ...baseBlock, gutendocs: { version: 1, directive: 'clue', render: { data: { 'gd-tone': 'tone' } } } },
      /gutendocs\.render\.data\.gd-tone/,
    ],
    [
      'unknown inline gutendocs key',
      { ...baseBlock, gutendocs: { version: 1, directive: 'clue', bogus: true } },
      /gutendocs\.bogus/,
    ],
    [
      'flattened root directive',
      { ...baseBlock, directive: 'clue' },
      /directive.*gutendocs/i,
    ],
  ];

  for (const [label, manifest, detailRe] of badInlineCases) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': JSON.stringify({ version: 1, title: 'GD35 Inline Err' }),
        ...inlineBlockFiles(manifest),
        'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
      });
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1, label);
      assert.match(
        err.toString(),
        /^blocks\/clue\/block\.json:1:1: error \[block-registry-invalid\] target="my-docs\/clue"/,
        `${label}: ${err.toString()}`,
      );
      assert.doesNotMatch(err.toString(), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label);
      assert.match(err.toString(), detailRe, `${label}: ${err.toString()}`);
    });
  }

  // 2. Inline + sidecar conflict reports both files with zero leaked absolute temp roots
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'GD35 Conflict' }),
      ...inlineBlockFiles(
        { ...baseBlock, gutendocs: { version: 1, directive: 'clue' } },
        { 'blocks/clue/gutendocs.json': '{ invalid sidecar json' },
      ),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    const errText = err.toString();
    assert.match(errText, /^blocks\/clue\/block\.json:1:1: error \[block-registry-invalid\] target="my-docs\/clue"/);
    assert.match(errText, /blocks\/clue\/gutendocs\.json/);
    assert.match(errText, /gutendocs/);
    assert.doesNotMatch(errText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  // 3. Inline default-render and saved-wrapper warnings cite block.json and gutendocs.render
  //    across both shared-graph and fallback paths, with identical output.
  {
    const createFallbackGraphApi = () => {
      let probeCount = 0;
      const api = {};
      Object.defineProperties(api, {
        buildContentGraph: {
          enumerable: true,
          get() {
            probeCount += 1;
            return undefined;
          },
        },
        validateContentGraph: {
          enumerable: true,
          get() {
            probeCount += 1;
            return undefined;
          },
        },
      });
      return { api, getProbeCount: () => probeCount };
    };

    const warningsOutputs = new Map();
    for (const modeLabel of ['shared graph', 'fallback']) {
      await withTempDir(async (dir) => {
        writeProjectFiles(dir, {
          'gutendocs.json': JSON.stringify({ version: 1, title: 'GD35 Warnings Parity' }),
          ...inlineBlockFiles({
            ...baseBlock,
            gutendocs: { version: 1, directive: 'clue', required: ['title'] },
          }),
          'docs/pages/a.md': '---\ntitle: A\n---\n\n:::clue[First]\nBody.\n:::\n',
          'docs/pages/b.md':
            '---\ntitle: B\n---\n\n<!-- wp:my-docs/clue {"title":"Saved"} -->\n<aside class="raw">Saved</aside>\n<!-- /wp:my-docs/clue -->\n',
        });
        const probe = modeLabel === 'fallback' ? createFallbackGraphApi() : null;
        const checkDeps = probe ? { graphApi: probe.api } : {};
        const out = createBufferStream();
        const err = createBufferStream();
        const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err, checkDeps });
        assert.equal(code, 0, `${modeLabel}: ${err.toString()}`);
        if (probe) {
          assert.ok(probe.getProbeCount() >= 2, `expected fallback graphApi probe >= 2, got ${probe.getProbeCount()}`);
        }
        const projectResult = await checkProject(loadConfig(dir), modeLabel === 'fallback' ? { graphApi: {} } : {});
        assert.equal(projectResult.usedSharedGraph, modeLabel === 'shared graph', modeLabel);
        const errText = err.toString();
        assert.match(errText, /warning \[block-default-render\].*block\.json.*gutendocs\.render/);
        assert.match(errText, /warning \[block-saved-wrapper\].*block\.json.*gutendocs\.render/);
        assert.doesNotMatch(errText, /gutendocs\.json/);
        warningsOutputs.set(modeLabel, { stdout: out.toString(), stderr: errText });
      });
    }
    assert.deepEqual(warningsOutputs.get('fallback'), warningsOutputs.get('shared graph'));

    // 3b. Inline block-attrs-invalid parity across shared-graph and fallback paths
    const attrOutputs = new Map();
    for (const modeLabel of ['shared graph', 'fallback']) {
      await withTempDir(async (dir) => {
        writeProjectFiles(dir, {
          'gutendocs.json': JSON.stringify({ version: 1, title: 'GD35 Attrs Parity' }),
          ...inlineBlockFiles({
            ...baseBlock,
            gutendocs: { version: 1, directive: 'clue', required: ['title'], render: {} },
          }),
          'docs/pages/c.md':
            '---\ntitle: C\n---\n\n<!-- wp:my-docs/clue {"title":"Ok","bogus":1} -->\nBody.\n<!-- /wp:my-docs/clue -->\n',
          'docs/pages/d.md':
            '---\ntitle: D\n---\n\n<!-- wp:my-docs/clue -->\nBody.\n<!-- /wp:my-docs/clue -->\n',
        });
        const probe = modeLabel === 'fallback' ? createFallbackGraphApi() : null;
        const checkDeps = probe ? { graphApi: probe.api } : {};
        const out = createBufferStream();
        const err = createBufferStream();
        const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err, checkDeps });
        assert.equal(code, 1, `${modeLabel}: ${err.toString()}`);
        if (probe) {
          assert.ok(probe.getProbeCount() >= 2, `expected fallback graphApi probe >= 2, got ${probe.getProbeCount()}`);
        }
        const projectResult = await checkProject(loadConfig(dir), modeLabel === 'fallback' ? { graphApi: {} } : {});
        assert.equal(projectResult.usedSharedGraph, modeLabel === 'shared graph', modeLabel);
        const attrErrors = projectResult.errors.filter((d) => d.code === 'block-attrs-invalid');
        assert.equal(attrErrors.length, 2, `${modeLabel}: ${JSON.stringify(projectResult.errors)}`);
        const cErr = attrErrors.find((d) => d.file === 'docs/pages/c.md');
        const dErr = attrErrors.find((d) => d.file === 'docs/pages/d.md');
        assert.equal(cErr?.key, 'bogus', modeLabel);
        assert.equal(cErr?.target, 'my-docs/clue', modeLabel);
        assert.match(cErr?.fix ?? '', /blocks\/clue\/block\.json/, modeLabel);
        assert.equal(dErr?.key, 'title', modeLabel);
        assert.equal(dErr?.target, 'my-docs/clue', modeLabel);
        assert.match(dErr?.fix ?? '', /blocks\/clue\/block\.json/, modeLabel);
        const errText = err.toString();
        assert.match(errText, /^docs\/pages\/c\.md:\d+:1: error \[block-attrs-invalid\] target="my-docs\/clue".*bogus.*blocks\/clue\/block\.json/m);
        assert.match(errText, /^docs\/pages\/d\.md:\d+:1: error \[block-attrs-invalid\] target="my-docs\/clue".*title.*blocks\/clue\/block\.json/m);
        assert.doesNotMatch(errText, /gutendocs\.json/);
        assert.doesNotMatch(errText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        attrOutputs.set(modeLabel, { stdout: out.toString(), stderr: errText });
      });
    }
    assert.deepEqual(attrOutputs.get('fallback'), attrOutputs.get('shared graph'));
  }

  // 4. Project directory containing spaces keeps exact clickable relative block path
  const spacedParent = mkdtempSync(path.join(os.tmpdir(), 'gd35 spaces project '));
  try {
    writeProjectFiles(spacedParent, {
      'gutendocs.json': JSON.stringify({ version: 1, title: 'Spaced Project' }),
      ...inlineBlockFiles({
        ...baseBlock,
        gutendocs: { version: 1, directive: 'clue', render: { tag: 'script' } },
      }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: spacedParent, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.match(err.toString(), /^blocks\/clue\/block\.json:1:1: error \[block-registry-invalid\] target="my-docs\/clue"/);
    assert.doesNotMatch(err.toString(), new RegExp(spacedParent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    rmSync(spacedParent, { recursive: true, force: true });
  }
});
