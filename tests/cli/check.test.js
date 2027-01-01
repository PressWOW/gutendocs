import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
          siteTitle: 'Clean Docs',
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

test('absent gutendocs.json checks with in-memory defaults, while malformed or symlink gutendocs.json stops discovery cleanly', async () => {
  // Absent gutendocs.json works in memory without creating a file
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'docs/pages/index.md': '# Welcome\n\nPlain Markdown without frontmatter.\n',
    });
    const before = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(err.toString(), '');
    assert.equal(out.toString(), 'Checked 1 document. 0 errors, 0 warnings.\n');
    assert.deepEqual(snapshotTree(dir), before, 'absent gutendocs.json must not be created by check');
  });

  // Broken JSON, duplicate key, unknown top-level key
  const configCases = [
    { name: 'invalid JSON', content: '{broken', pattern: /^gutendocs\.json:1:2: error \[config-invalid\]/ },
    {
      name: 'duplicate JSON key',
      content: '{"version":1,"siteTitle":"A","siteTitle":"B"}',
      pattern: /^gutendocs\.json:1:\d+: error \[config-invalid\]/,
    },
    {
      name: 'unknown key',
      content: JSON.stringify({ version: 1, siteTitle: 'Docs', nope: true }),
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
        'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Bad Paths', paths: rawPaths }),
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

test('invalid block manifest or stray sidecar inside blocks/ emits block-registry-invalid', async () => {
  const cases = [
    {
      name: 'reserved core/ block name in block.json',
      files: {
        'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Bad Block' }),
        'blocks/bad-block/block.json': JSON.stringify({
          apiVersion: 3,
          name: 'core/custom',
          title: 'Bad Block',
          category: 'text',
        }),
      },
      filePattern: /^blocks\/bad-block\/block\.json:1:1: error \[block-registry-invalid\]/,
    },
    {
      name: 'stray gutendocs.json sidecar in blocks/',
      files: {
        'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Sidecar Block' }),
        'blocks/legacy-block/block.json': JSON.stringify({
          apiVersion: 3,
          name: 'demo/legacy',
          title: 'Legacy',
          category: 'text',
        }),
        'blocks/legacy-block/gutendocs.json': JSON.stringify({ directive: 'legacy' }),
      },
      filePattern: /^blocks\/legacy-block\/(?:gutendocs|block)\.json:1:1: error \[block-registry-invalid\]/,
    },
    {
      name: 'reserved core layout directive slug in block.json',
      files: {
        'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Reserved Directive' }),
        'blocks/custom-cta/block.json': JSON.stringify({
          apiVersion: 3,
          name: 'demo/custom-cta',
          title: 'Custom CTA',
          category: 'design',
          gutendocs: { directive: 'cta', aliases: ['button'] },
        }),
      },
      filePattern: /^blocks\/custom-cta\/block\.json:1:1: error \[block-registry-invalid\]/,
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

test('multi-file check collects all independent errors in deterministic UTF-8 order and returns graph + blockRegistry', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Multi Error Site' }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nValid page.\n',
      'docs/pages/bad_name.md': '---\ntitle: Bad Name\n---\n\nBody.\n',
      'docs/pages/dup.md': '---\ntitle: Dup File\n---\n\nBody.\n',
      'docs/pages/dup/index.md': '---\ntitle: Dup Index\n---\n\nBody.\n',
      'docs/pages/bad-meta.md': '---\norder: "not-an-int"\n---\n\nBad metadata.\n',
      'docs/pages/orphan.md': '---\ntitle: Orphan\nparent: nope\n---\n\nBody.\n',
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
      byCode('metadata-invalid').some((d) => d.file === 'docs/pages/bad_name.md'),
      `Expected invalid stem diagnostic for bad_name.md, got:\n${errText}`,
    );
    assert.ok(
      byCode('route-conflict').some(
        (d) => d.file === 'docs/pages/dup.md' || d.file === 'docs/pages/dup/index.md',
      ),
    );
    assert.ok(byCode('metadata-invalid').some((d) => d.file === 'docs/pages/bad-meta.md'));
    assert.ok(
      byCode('metadata-invalid').some((d) => d.file === 'docs/pages/orphan.md' && /target="parent"/.test(d.rest)),
    );
    assert.ok(byCode('parse-invalid').some((d) => d.file === 'docs/pages/bad-syntax.md'));
    assert.ok(byCode('roundtrip-mismatch').some((d) => d.file === 'docs/pages/synced.md'));
    assert.ok(
      parsedLines.some((d) => d.file === 'docs/pages/bad-utf8.md' && /UTF-8/i.test(d.rest)),
      `Expected UTF-8 error for bad-utf8.md, got:\n${errText}`,
    );

    assert.match(out1.toString(), /^Checked \d+ documents\. \d+ errors, 0 warnings\.\n$/);

    const projectRes = await checkProject(loadConfig(dir));
    assert.equal(projectRes.ok, false);
    assert.equal(projectRes.exitCode, 1);
    assert.ok(projectRes.graph && Array.isArray(projectRes.graph.documents));
    assert.ok(projectRes.blockRegistry && projectRes.blockRegistry.blocks instanceof Map);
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

test('gutendocs check CLI rejects unexpected flags/args and passes offline on the built-in blocks fixture', async () => {
  await withTempDir(async (dir) => {
    for (const badArgs of [['check', '--unknown'], ['check', 'extra-arg']]) {
      const err = createBufferStream();
      const code = await runCli(badArgs, { cwd: dir, stdout: createBufferStream(), stderr: err });
      assert.equal(code, 1);
      assert.match(err.toString(), /Error \[cli\]/);
      assert.match(err.toString(), /Fix: Usage: gutendocs check/);
    }
  });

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

function createClueBlockFiles(manifestOverrides = {}, extraFiles = {}) {
  return {
    'blocks/clue/block.json': JSON.stringify(
      {
        apiVersion: 3,
        name: 'my-docs/clue',
        title: 'Clue',
        category: 'text',
        attributes: {
          title: { type: 'string' },
          tone: { type: 'string', enum: ['info', 'warn'], default: 'info' },
        },
        gutendocs: { directive: 'clue', required: ['title'] },
        ...manifestOverrides,
      },
      null,
      2,
    ),
    'blocks/clue/render.php': '<?php echo "<aside>" . esc_html( $attributes["title"] ?? "" ) . $content . "</aside>";\n',
    'blocks/clue/editor.js': '// editor.js must never execute in Node during gutendocs check\nthrow new Error("editor.js executed");\n',
    ...extraFiles,
  };
}

test('GD-57 offline gutendocs check validates custom blocks, attributes, static vs dynamic anchors, and wrapperless blocks', async () => {
  // 1. Valid dynamic block with inline gutendocs passes offline with exit 0, never executes editor.js,
  //    checks inner Markdown headings statically, and defers unresolved dynamic block anchors to build (1 warning)
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Clue Valid' }),
      ...createClueBlockFiles(),
      'blocks/static-badge/block.json': JSON.stringify({
        apiVersion: 3,
        name: 'my-docs/static-badge',
        title: 'Static Badge',
        category: 'text',
      }),
      'blocks/static-badge/editor.js': 'throw new Error("static editor.js executed");\n',
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        ':::clue[Secret Hint]',
        '## Inside Hint',
        '',
        'Compact title syntax.',
        ':::',
        '',
        ':::clue {"title":"A","tone":"info"}',
        'JSON attribute syntax.',
        ':::',
        '',
        '[inner heading](#inside-hint)',
        '[dynamic target](#rendered-by-php)',
        '[static heading](/static-page/#saved-heading)',
        '',
      ].join('\n'),
      'docs/pages/static-page.md': [
        '---',
        'title: Static Page',
        '---',
        '',
        '<!-- wp:my-docs/static-badge -->',
        '<div class="wp-block-my-docs-static-badge"><h2>Saved Heading</h2></div>',
        '<!-- /wp:my-docs/static-badge -->',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.equal(out.toString(), 'Checked 2 documents. 0 errors, 1 warning.\n');
    assert.match(err.toString(), /warning \[unverified-dynamic-target\] target="#rendered-by-php"/);
    assert.doesNotMatch(err.toString(), /inside-hint|saved-heading/);
  });

  // 1b. Static save() block page keeps strict broken-anchor errors (0 dynamic warnings)
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Static Strict Anchors' }),
      'blocks/static-badge/block.json': JSON.stringify({
        apiVersion: 3,
        name: 'my-docs/static-badge',
        title: 'Static Badge',
        category: 'text',
      }),
      'blocks/static-badge/editor.js': '// stub\n',
      'docs/pages/index.md': [
        '---',
        'title: Static Strict',
        '---',
        '',
        '<!-- wp:my-docs/static-badge -->',
        '<div class="wp-block-my-docs-static-badge"><h2>Saved Heading</h2></div>',
        '<!-- /wp:my-docs/static-badge -->',
        '',
        '[broken](#missing-heading)',
        '',
      ].join('\n'),
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.equal(out.toString(), 'Checked 1 document. 1 error, 0 warnings.\n');
    assert.match(err.toString(), /error \[broken-anchor\] target="#missing-heading"/);
  });

  // 2. Invalid directive attributes -> parse-invalid at exact line (exit 1)
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Clue Bad Directive' }),
      ...createClueBlockFiles(),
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

  // 3. Wrapperless Gutenberg block comments: unknown attr, bad enum/type, missing required (including nested) ->
  //    block-attrs-invalid at exact source lines collecting all independent errors
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Clue Comment Errors' }),
      ...createClueBlockFiles(),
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

  // 4. Real checkProject returns graph, blockRegistry, and block-attrs-invalid with zero render-warning codes
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Clue Graph Path' }),
      ...createClueBlockFiles(),
      'docs/pages/a.md': '---\ntitle: A\n---\n\n:::clue[Valid]\nBody.\n:::\n',
      'docs/pages/b.md': '---\ntitle: B\n---\n\n<!-- wp:my-docs/clue {} /-->\n',
    });
    const res = await checkProject(loadConfig(dir));
    assert.ok(res.graph && res.blockRegistry);
    assert.equal(res.exitCode, 1);
    assert.equal(res.errorCount, 1);
    assert.equal(res.warningCount, 0);
    assert.equal(res.diagnostics[0].file, 'docs/pages/b.md');
    assert.equal(res.diagnostics[0].code, 'block-attrs-invalid');
    assert.equal(res.diagnostics[0].severity, 'error');
    assert.equal(res.diagnostics[0].line, 5);
  });
});

test('real merged GD-14 metadata, asset, and siteUrl integration in gutendocs check', async () => {
  // 1. Valid inherited metadata hierarchy + siteUrl subpath + featuredImage + custom postTypes
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify(
        {
          version: 1,
          siteTitle: 'GD14 Handbook',
          siteUrl: 'https://example.org/manual/',
          postTypes: {
            guides: { type: 'guide', label: 'Guides', hierarchical: true },
          },
          defaults: {
            seo: {
              description: 'Product handbook',
              noindex: false,
              image: 'assets/social.png',
            },
            feed: true,
          },
        },
        null,
        2,
      ),
      'docs/assets/social.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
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
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD14 Entry Assets' }, null, 2),
      'docs/pages/not-an-image.txt': 'plain text',
      'docs/pages/missing-img.md': [
        '---',
        'title: Missing Img',
        'parent: ghost-parent',
        'featuredImage: ./missing-hero.jpg',
        '---',
        '',
        'Body.',
        '',
      ].join('\n'),
      'docs/pages/asset-and-roundtrip.md': [
        '---',
        'title: Asset And Roundtrip',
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

    // Removed parent frontmatter + missing featuredImage report BOTH errors on the same file,
    // while an asset-only error still runs round-trip checks on the same file
    assert.match(errText, /docs\/pages\/missing-img\.md:3:\d+: error \[metadata-invalid\] target="parent"/);
    assert.match(errText, /docs\/pages\/missing-img\.md:4:\d+: error \[missing-asset\] target="\.\/missing-hero\.jpg"/);
    assert.match(errText, /docs\/pages\/asset-and-roundtrip\.md:3:\d+: error \[missing-asset\] target="\.\/missing-hero\.jpg"/);
    assert.match(errText, /docs\/pages\/asset-and-roundtrip\.md:6:1: error \[roundtrip-mismatch\]/);

    // Unsafe traversal, symlink, and non-image .txt at exact line 3
    assert.match(errText, /docs\/pages\/escape-img\.md:3:\d+: error \[unsafe-asset\] target="\.\.\/\.\.\/outside\.jpg"/);
    assert.match(errText, /docs\/pages\/symlink-img\.md:3:\d+: error \[unsafe-asset\] target="\.\/linked\.jpg"/);
    assert.match(errText, /docs\/pages\/non-image\.md:3:\d+: error \[unsafe-asset\] target="\.\/not-an-image\.txt"/);

    // Combined invalid frontmatter + missing featuredImage reports BOTH errors in the same file
    assert.match(errText, /docs\/pages\/combined-errors\.md:4:\d+: error \[metadata-invalid\]/);
    assert.match(errText, /docs\/pages\/combined-errors\.md:5:\d+: error \[missing-asset\] target="\.\/also-missing\.png"/);
  });

  // 3. Config-level defaults.seo.image errors (even with 0 docs!)
  await withTempDir(async (dir) => {
    const outsideImg = path.join(dir, 'outside-social.jpg');
    writeFileSync(outsideImg, Buffer.from([0xff, 0xd8, 0xff]));
    mkdirSync(path.join(dir, 'docs', 'assets'), { recursive: true });
    symlinkSync(outsideImg, path.join(dir, 'docs', 'assets', 'linked-outside.jpg'));

    writeProjectFiles(dir, {
      'gutendocs.json': [
        '{',
        '  "version": 1,',
        '  "siteTitle": "Bad Config Assets",',
        '  "defaults": {',
        '    "seo": {',
        '      "image": "assets/missing-default.png"',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    });

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    assert.equal(out.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n');
    assert.match(err.toString(), /^gutendocs\.json:6:\d+: error \[missing-asset\] target="assets\/missing-default\.png"/);

    // Symlinked defaults.seo.image -> unsafe-asset
    writeProjectFiles(dir, {
      'gutendocs.json': [
        '{',
        '  "version": 1,',
        '  "siteTitle": "Bad Config Symlink",',
        '  "defaults": {',
        '    "seo": {',
        '      "image": "assets/linked-outside.jpg"',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    });
    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli(['check'], { cwd: dir, stdout: out2, stderr: err2 });
    assert.equal(code2, 1);
    assert.equal(out2.toString(), 'Checked 0 documents. 1 error, 0 warnings.\n');
    assert.match(err2.toString(), /^gutendocs\.json:6:\d+: error \[unsafe-asset\] target="assets\/linked-outside\.jpg"/);
  });

  // 4. Invalid siteUrl (loopback, query/fragment) stops discovery cleanly with config-invalid at exact line:col
  for (const badSiteUrl of ['http://localhost:3000/', 'https://example.org/docs/?a=1#frag']) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': [
          '{',
          '  "version": 1,',
          '  "siteTitle": "Bad SiteUrl",',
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

test('real merged GD-15 content graph integration catches links, drafts, anchors, inner block headings, media, aliases, and dynamic warnings with zero writes or network', async () => {
  const headingBlockFiles = {
    'blocks/section-box/block.json': JSON.stringify(
      {
        apiVersion: 3,
        name: 'my-docs/section-box',
        title: 'Section Box',
        category: 'text',
        attributes: {
          title: { type: 'string' },
        },
        gutendocs: {
          directive: 'section-box',
          required: ['title'],
        },
      },
      null,
      2,
    ),
    'blocks/section-box/render.php': '<?php echo "<section>" . $content . "</section>";\n',
    'blocks/section-box/editor.js': 'throw new Error("editor.js must never execute");\n',
  };

  // 1. Full real GD-15 error matrix (no mocked graphApi!) + valid inner custom block heading passing cleanly
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD15 Full Graph' }, null, 2),
      ...headingBlockFiles,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'Broken md link: [Missing MD](./missing-doc.md).',
        'Broken route link: [Missing Route](/no-such-route/).',
        'Draft link: [Secret Draft](/secret-draft/).',
        'Broken anchor: [Bad Fragment](/plain/#does-not-exist).',
        'Valid inner block heading anchor: [Custom Heading](/guide/#custom-block-heading).',
        'Missing media: ![Broken Image](./missing-pic.png).',
        'External skipped: [External](https://example.invalid/no-network).',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        '---',
        '',
        ':::section-box[Wrapper]',
        '## Custom Block Heading',
        '',
        'Content inside custom block.',
        ':::',
        '',
      ].join('\n'),
      'docs/pages/plain.md': '---\ntitle: Plain\n---\n\n## Present\n',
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
      assert.match(errText, /docs\/pages\/index\.md:8:\d+: error \[broken-anchor\] target="\/plain\/#does-not-exist"/);
      assert.doesNotMatch(errText, /custom-block-heading/, 'inner Markdown heading inside custom block must resolve cleanly');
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
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD15 Warnings Only' }, null, 2),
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

test('GD-57 block-registry-invalid diagnostics for stray gutendocs.json, misplaced root keys, unknown gutendocs keys, and spaced project paths', async () => {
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

  // 1. Unknown gutendocs keys (version, render, bogus) and misplaced root mapping keys fail fast
  const badInlineCases = [
    ['removed gutendocs.version', { ...baseBlock, gutendocs: { version: 1, directive: 'clue' } }, /version/],
    ['removed gutendocs.render', { ...baseBlock, gutendocs: { directive: 'clue', render: { tag: 'aside' } } }, /render/],
    ['unknown gutendocs key', { ...baseBlock, gutendocs: { directive: 'clue', bogus: true } }, /bogus/],
    ['misplaced root directive', { ...baseBlock, directive: 'clue' }, /directive.*gutendocs/i],
    ['misplaced root required', { ...baseBlock, required: ['title'] }, /required.*gutendocs/i],
  ];

  for (const [label, manifest, detailRe] of badInlineCases) {
    await withTempDir(async (dir) => {
      writeProjectFiles(dir, {
        'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD57 Inline Err' }),
        ...inlineBlockFiles(manifest),
        'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
      });
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1, label);
      assert.match(
        err.toString(),
        /^blocks\/clue\/block\.json:1:1: error \[block-registry-invalid\]/,
        `${label}: ${err.toString()}`,
      );
      assert.doesNotMatch(err.toString(), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label);
      assert.match(err.toString(), detailRe, `${label}: ${err.toString()}`);
    });
  }

  // 2. Stray block-local gutendocs.json fails with exact clickable relative path and zero leaked temp roots
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD57 Stray Sidecar' }),
      ...inlineBlockFiles(baseBlock, { 'blocks/clue/gutendocs.json': '{"directive":"clue"}' }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n\nHello.\n',
    });
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    const errText = err.toString();
    assert.match(errText, /^blocks\/clue\/(?:gutendocs|block)\.json:1:1: error \[block-registry-invalid\]/);
    assert.match(errText, /blocks\/clue\/gutendocs\.json/);
    assert.doesNotMatch(errText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  // 3. Project directory containing spaces keeps exact clickable relative block path
  const spacedParent = mkdtempSync(path.join(os.tmpdir(), 'gd57 spaces project '));
  try {
    writeProjectFiles(spacedParent, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Spaced Project' }),
      ...inlineBlockFiles({
        ...baseBlock,
        gutendocs: { version: 1, directive: 'clue' },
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

test('gutendocs check accepts empty seo.description while rejecting empty seo.title, whitespace-only seo.description, and removed defaults.seo.title', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({
        version: 1,
        siteTitle: 'Override Check',
        defaults: {
          seo: {
            description: 'Inherited description',
          },
        },
      }),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        'seo:',
        '  description: ""',
        '---',
        '',
        'Hello.',
        '',
      ].join('\n'),
    });

    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 0, err.toString());
    assert.match(out.toString(), /Checked 1 document\. 0 errors, 0 warnings\./);

    // Empty seo.title fails cleanly
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\nseo:\n  title: ""\n---\n\nHello.\n',
      'utf8',
    );
    const errEmptyTitle = createBufferStream();
    const emptyTitleCode = await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: errEmptyTitle });
    assert.equal(emptyTitleCode, 1);
    assert.match(errEmptyTitle.toString(), /error \[metadata-invalid\].*seo\.title/);

    // Whitespace-only seo.description still fails cleanly
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\nseo:\n  description: "   "\n---\n\nHello.\n',
      'utf8',
    );
    const errBad = createBufferStream();
    const badCode = await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: errBad });
    assert.equal(badCode, 1);
    assert.match(errBad.toString(), /error \[metadata-invalid\].*seo\.description/);

    // Removed defaults.seo.title fails cleanly pointing to titlePattern under postTypes
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\n---\n\nHello.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify({ version: 1, siteTitle: 'Override Check', defaults: { seo: { title: 'Legacy Title' } } }),
      'utf8',
    );
    const errRemovedCfg = createBufferStream();
    const removedCfgCode = await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: errRemovedCfg });
    assert.equal(removedCfgCode, 1);
    assert.match(errRemovedCfg.toString(), /error \[config-invalid\].*defaults\.seo\.title/);
    assert.match(errRemovedCfg.toString(), /titlePattern/);
  });
});

test('gutendocs check flags public links to draft, pending, private, and future targets across pages, posts, and configured types (relative .md, route, alias)', async () => {
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify(
        {
          version: 1,
          siteTitle: 'Mixed Status Check',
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
        '[WIP MD](./wip-draft.md)',
        '[Review Route](/posts/in-review/)',
        '[Internal Alias](/old-internal-only/)',
        '[Upcoming Alias](/old-upcoming/)',
        '',
      ].join('\n'),
      'docs/posts/release.md': [
        '---',
        'title: Release Notes',
        'status: publish',
        '---',
        '',
        '[WIP Alias](/old-wip-draft/)',
        '[Internal MD](../guides/internal-only.md)',
        '',
      ].join('\n'),
      'docs/guides/start.md': [
        '---',
        'title: Getting Started',
        '---',
        '',
        '[Review Alias](/old-in-review/)',
        '[Upcoming Route](/guides/upcoming/)',
        '[WIP Route](/wip-draft/)',
        '[Review MD](../posts/in-review.md)',
        '[Internal Route](/guides/internal-only/)',
        '[Upcoming MD](./upcoming.md)',
        '',
      ].join('\n'),
      'docs/pages/wip-draft.md': '---\ntitle: WIP Draft\nstatus: draft\naliases:\n  - /old-wip-draft/\n---\n\nDraft.\n',
      'docs/posts/in-review.md': '---\ntitle: In Review\nstatus: pending\naliases:\n  - /old-in-review/\n---\n\nPending.\n',
      'docs/guides/internal-only.md': '---\ntitle: Internal Only\nstatus: private\naliases:\n  - /old-internal-only/\n---\n\nPrivate.\n',
      'docs/guides/upcoming.md': '---\ntitle: Upcoming\nstatus: future\naliases:\n  - /old-upcoming/\n---\n\nFuture.\n',
    });

    const before = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['check'], { cwd: dir, stdout: out, stderr: err });
    assert.equal(code, 1);
    const errText = err.toString();

    const expected = [
      ['docs/pages/index.md', './wip-draft.md', 'links to draft "pages/wip-draft.md"'],
      ['docs/pages/index.md', '/posts/in-review/', 'links to pending "posts/in-review.md"'],
      ['docs/pages/index.md', '/old-internal-only/', 'links to private "guides/internal-only.md"'],
      ['docs/pages/index.md', '/old-upcoming/', 'links to future "guides/upcoming.md"'],
      ['docs/posts/release.md', '/old-wip-draft/', 'links to draft "pages/wip-draft.md"'],
      ['docs/posts/release.md', '../guides/internal-only.md', 'links to private "guides/internal-only.md"'],
      ['docs/guides/start.md', '/old-in-review/', 'links to pending "posts/in-review.md"'],
      ['docs/guides/start.md', '/guides/upcoming/', 'links to future "guides/upcoming.md"'],
      ['docs/guides/start.md', '/wip-draft/', 'links to draft "pages/wip-draft.md"'],
      ['docs/guides/start.md', '../posts/in-review.md', 'links to pending "posts/in-review.md"'],
      ['docs/guides/start.md', '/guides/internal-only/', 'links to private "guides/internal-only.md"'],
      ['docs/guides/start.md', './upcoming.md', 'links to future "guides/upcoming.md"'],
    ];

    for (const [file, target, phrase] of expected) {
      const line = errText
        .trimEnd()
        .split('\n')
        .find((l) => l.startsWith(`${file}:`) && l.includes(`error [draft-link] target="${target}"`));
      assert.ok(line, `Missing draft-link for ${file} -> ${target} in:\n${errText}`);
      assert.ok(line.includes(phrase), `Expected "${phrase}" in line: ${line}`);
    }

    assert.equal(out.toString(), 'Checked 7 documents. 12 errors, 0 warnings.\n');
    assert.deepEqual(snapshotTree(dir), before, 'gutendocs check must not mutate disk');
  });
});

test('GD-73: gutendocs check accepts mixed-case content/links/permalinks/aliases and rejects case-only & reserved collisions', async () => {
  const isCaseSensitiveFs = (dir) => {
    const probeUpper = path.join(dir, '.gd73-CaseProbe');
    writeFileSync(probeUpper, '1');
    const sensitive = !existsSync(path.join(dir, '.gd73-caseprobe'));
    rmSync(probeUpper, { force: true });
    return sensitive;
  };
  const md = (title, body = 'Body.') => `---\ntitle: ${title}\n---\n\n${body}\n`;

  // 1. Valid mixed-case project (including CPT folder, .MD, case-mismatched links, and static/CNAME) passes without mutating disk
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({
        version: 1,
        siteTitle: 'Mixed Case Docs',
        siteUrl: 'https://example.org/manual/',
        staticFiles: ['CNAME'],
        postTypes: {
          posts: { permalink: '/Blog/%year%/%postname%/' },
          handbooks: { type: 'handbook', label: 'Handbooks', hierarchical: true, permalink: '/Docs/%path%/' },
        },
      }),
      'static/CNAME': 'docs.example.org\n',
      'docs/pages/Index.md': md(
        'Home',
        '[Guides MD](./Guides/Index.md) [Release Upper MD](./Guides/Release-Notes.MD#install-step) ' +
          '[Release Lower MD](./guides/release-notes.md) [Route Upper](/Guides/Release-Notes/) ' +
          '[Alt Leaf](/Alt/Leaf/) [Ref Placeholder](/Ref/) [Blog Post](/Blog/2026/Hello-World/) ' +
          '[Handbook MD](../handbooks/getting-started/install.md) [Handbook Route](/Docs/Getting-Started/Install/) ' +
          '[Same Site Upper](https://example.org/manual/Guides/Release-Notes/) [Static CNAME](/CNAME)',
      ),
      'docs/pages/Guides/Index.md': md('Guides', '[Setup](./release-notes.md)'),
      'docs/pages/Guides/Release-Notes.MD': '---\ntitle: Release Notes\naliases:\n  - /Old-Path/Setup\n---\n\n## Install Step\n\nBack [Home](../index.md).\n',
      'docs/pages/Alt.md': md('Alt'),
      'docs/pages/Alt/Leaf.md': md('Alt Leaf'),
      'docs/pages/Ref/Deep.md': md('Deep'),
      'docs/posts/Hello-World.md': '---\ntitle: Hello World\ndate: 2026-05-14\n---\n\nPost body.\n',
      'docs/handbooks/Getting-Started/Install.MD': md('Install Handbook'),
    });

    const before = snapshotTree(dir);
    const err = createBufferStream();
    assert.equal(await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: err }), 0, err.toString());
    assert.equal(err.toString(), '');
    assert.deepEqual(snapshotTree(dir), before, 'gutendocs check must not mutate disk');
  });

  // 2. Collisions and invalid slugs fail cleanly (OS-safe always; same-path case-only collisions on case-sensitive FS)
  await withTempDir(async (dir) => {
    const caseSensitive = isCaseSensitiveFs(dir);
    const files = {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Collision Site' }),
      'docs/pages/index.md': md('Home'),
      'docs/pages/section/Index.md': md('Section Index'),
      'docs/pages/Section.md': md('Section File'),
      'docs/pages/Assets/page.md': md('Bad Asset Path'),
      'docs/pages/Guides/Assets/nested.md': md('Nested Bad Asset'),
      'docs/pages/Pagefind.md': md('Bad Pagefind'),
      'docs/pages/Has Space.md': md('Space'),
      'docs/pages/Über.md': md('Non-ASCII'),
    };
    const csPairs = [
      ['docs/pages/About.md', 'docs/pages/about.md'],
      ['docs/pages/Notes.md', 'docs/pages/Notes.MD'],
      ['docs/pages/Topics/a.md', 'docs/pages/topics/b.md'],
      ['docs/pages/Deep/Sub/a.md', 'docs/pages/Deep/sub/b.md'],
      ['docs/posts/News.md', 'docs/posts/news.md'],
    ];
    if (caseSensitive) {
      for (const [a, b] of csPairs) {
        files[a] = md('A');
        files[b] = md('B');
      }
    }
    writeProjectFiles(dir, files);

    const err = createBufferStream();
    assert.equal(await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: err }), 1);
    const lines = err.toString().trimEnd().split('\n');
    const hasDiag = (candidates, diagCode, targetRe = null) =>
      candidates.some((file) =>
        lines.some((l) => l.startsWith(`${file}:`) && l.includes(`error [${diagCode}]`) && (!targetRe || targetRe.test(l))),
      );

    for (const [candidates, code, targetRe] of [
      [['docs/pages/section/Index.md', 'docs/pages/Section.md'], 'route-conflict', /\/section\//],
      [['docs/pages/Assets/page.md'], 'metadata-invalid'],
      [['docs/pages/Guides/Assets/nested.md'], 'metadata-invalid'],
      [['docs/pages/Pagefind.md'], 'route-conflict', /\/pagefind/],
      [['docs/pages/Has Space.md'], 'metadata-invalid'],
      [['docs/pages/Über.md'], 'metadata-invalid'],
      ...(caseSensitive ? csPairs.map((pair) => [pair, 'route-conflict']) : []),
    ]) {
      assert.ok(hasDiag(candidates, code, targetRe), `Expected ${code} for ${candidates.join(' | ')} in:\n${err.toString()}`);
    }
  });

  // 3. `gutendocs build` fails cleanly with route-conflict on a collision-only fixture
  await withTempDir(async (dir) => {
    const [a, b] = isCaseSensitiveFs(dir)
      ? ['docs/pages/About.md', 'docs/pages/about.md']
      : ['docs/pages/Section.md', 'docs/pages/section/Index.md'];
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'Build Collision Site' }),
      'docs/pages/index.md': md('Home'),
      [a]: md('A'),
      [b]: md('B'),
    });
    const buildErr = createBufferStream();
    assert.equal(await runCli(['build'], { cwd: dir, stdout: createBufferStream(), stderr: buildErr }), 1);
    assert.match(buildErr.toString(), /\[route-conflict\]/);
    assert.equal(existsSync(path.join(dir, 'dist')), false);
  });
});

test('GD-71: gutendocs init omits docs/patterns/, and gutendocs check validates patterns (including mixed-case) and inline navigation blocks offline', async () => {
  // 1. gutendocs init must not scaffold docs/patterns/
  await withTempDir(async (dir) => {
    const out = createBufferStream();
    const err = createBufferStream();
    assert.equal(await runCli(['init', 'fresh-site'], { cwd: dir, stdout: out, stderr: err }), 0, err.toString());
    assert.equal(existsSync(path.join(dir, 'fresh-site', 'docs', 'patterns')), false, 'gutendocs init must not create docs/patterns/');
  });

  // 2. Valid patterns (lowercase, subfolder, mixed-case GD-73, nested, overrides, unsynced) + inline navigation pass offline
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD-71 Clean Check' }),
      'docs/patterns/assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>',
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        '<!-- wp:block {"ref":"../patterns/Shared/MyCTA.md","content":{"title":{"content":"Custom"}}} /-->',
        '',
        '<!-- wp:navigation -->',
        '<!-- wp:navigation-link {"label":"Guide","url":"./guide.md#install"} /-->',
        '<!-- /wp:navigation -->',
        '',
      ].join('\n'),
      'docs/pages/guide.md': '---\ntitle: Guide\n---\n\n## Install\n\nSteps.\n',
      'docs/patterns/Shared/MyCTA.md': [
        '---',
        'title: My CTA',
        '---',
        '',
        '<!-- wp:block {"ref":"../leaf.md"} /-->',
        '',
      ].join('\n'),
      'docs/patterns/leaf.md': [
        '---',
        'title: Leaf Pattern',
        '---',
        '',
        'Read [Guide](../pages/guide.md#install).',
        '',
        '![Icon](./assets/icon.svg)',
        '',
      ].join('\n'),
      'docs/patterns/unsynced-card.md': '---\ntitle: Unsynced Card\nwp_pattern_sync_status: unsynced\n---\n\nCard template.\n',
    });

    const before = snapshotTree(dir);
    const out = createBufferStream();
    const err = createBufferStream();
    assert.equal(await runCli(['check'], { cwd: dir, stdout: out, stderr: err }), 0, err.toString());
    assert.equal(err.toString(), '');
    assert.equal(out.toString(), 'Checked 5 documents. 0 errors, 0 warnings.\n');
    assert.deepEqual(snapshotTree(dir), before);
  });

  // 3. Invalid pattern/navigation refs and broken internals fail with exact file/line diagnostics
  await withTempDir(async (dir) => {
    writeProjectFiles(dir, {
      'gutendocs.json': JSON.stringify({ version: 1, siteTitle: 'GD-71 Errors' }),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '<!-- wp:block {"ref":42} /-->',
        '<!-- wp:navigation {"ref":7} /-->',
        '<!-- wp:block {"ref":"../patterns/nope.md"} /-->',
        '<!-- wp:block {"ref":"./other.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/draft.md"} /-->',
        '[Link to pattern](../patterns/broken-pat.md)',
        '<!-- wp:navigation -->',
        '<!-- wp:navigation-link {"label":"Broken Nav","url":"./missing-nav.md"} /-->',
        '<!-- /wp:navigation -->',
        '',
      ].join('\n'),
      'docs/pages/other.md': '---\ntitle: Other\n---\n\nBody.\n',
      'docs/patterns/draft.md': '---\ntitle: Draft Pattern\nstatus: draft\n---\n\nWIP.\n',
      'docs/patterns/broken-pat.md': [
        '---',
        'title: Broken Pattern',
        '---',
        '<!-- wp:block {"ref":"./broken-pat.md"} /-->',
        '![Missing](./assets/missing.png)',
        '',
      ].join('\n'),
    });

    const out = createBufferStream();
    const err = createBufferStream();
    assert.equal(await runCli(['check'], { cwd: dir, stdout: out, stderr: err }), 1);
    const errText = err.toString();
    assert.match(errText, /docs\/pages\/index\.md:4:\d+: error \[invalid-target\] target="42"/);
    assert.match(errText, /docs\/pages\/index\.md:5:\d+: error \[invalid-target\] target="7"/);
    assert.match(errText, /docs\/pages\/index\.md:6:\d+: error \[broken-link\] target="\.\.\/patterns\/nope\.md"/);
    assert.match(errText, /docs\/pages\/index\.md:7:\d+: error \[invalid-target\] target="\.\/other\.md"/);
    assert.match(errText, /docs\/pages\/index\.md:8:\d+: error \[draft-link\] target="\.\.\/patterns\/draft\.md"/);
    assert.match(errText, /docs\/pages\/index\.md:9:\d+: error \[invalid-target\] target="\.\.\/patterns\/broken-pat\.md"/);
    assert.match(errText, /docs\/pages\/index\.md:11:\d+: error \[broken-link\] target="\.\/missing-nav\.md"/);
    assert.match(errText, /docs\/patterns\/broken-pat\.md:4:\d+: error \[invalid-target\] target="\.\/broken-pat\.md"/);
    assert.match(errText, /docs\/patterns\/broken-pat\.md:5:\d+: error \[missing-asset\] target="\.\/assets\/missing\.png"/);
  });
});
