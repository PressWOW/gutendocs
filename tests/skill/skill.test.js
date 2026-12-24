import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { parse as parseYaml } from 'yaml';
import { discoverBlocks } from '../../src/blocks/index.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { loadConfig, validateConfig } from '../../src/config/index.js';
import { runCli } from '../../src/cli/index.js';
import { parseDocument, serializeDocument, validateTree } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md');
const skill = readFileSync(SKILL_PATH, 'utf8');

function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, rel, acc);
    } else if (entry.isFile()) {
      acc.push(rel);
    }
  }
  return acc.sort();
}

function collectBlockNames(node, names = new Set()) {
  if (!node || typeof node !== 'object') return names;
  if (typeof node.name === 'string') names.add(node.name);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectBlockNames(child, names);
  }
  return names;
}

function runCliProcess(args, cwd, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGTERM',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function extractFences(markdown) {
  const fences = [];
  const lines = markdown.split('\n');
  let open = null;
  for (const line of lines) {
    if (!open) {
      const match = /^(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (match) open = { marker: match[1], info: match[2].trim(), lines: [] };
    } else if (line.startsWith(open.marker) && /^(`{3,}|~{3,})\s*$/.test(line)) {
      fences.push({ info: open.info, body: open.lines.join('\n') + '\n' });
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  assert.equal(open, null, 'SKILL.md must not contain an unclosed fenced block');
  return fences;
}

const fences = extractFences(skill);

test('skill frontmatter follows the Agent Skills format', () => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  assert.ok(match, 'SKILL.md must start with YAML frontmatter');
  const frontmatter = parseYaml(match[1]);
  assert.equal(typeof frontmatter, 'object');
  assert.deepEqual(Object.keys(frontmatter).sort(), ['description', 'name']);
  assert.equal(frontmatter.name, 'gutendocs');
  assert.equal(typeof frontmatter.description, 'string');
  assert.ok(frontmatter.description.trim().length >= 40, 'description must be trigger-focused, not a stub');
  assert.ok(!/^name:\s*["']/m.test(match[1]), 'name should be a plain scalar');
});

test('skill never instructs creating llms.txt or .md output twins', () => {
  for (const line of skill.split('\n')) {
    if (/llms(-full)?\.txt|\.md` output twins/.test(line)) {
      assert.match(line, /do not|never/i, `excluded output may only appear as a prohibition: ${line}`);
    }
  }
  assert.match(skill, /Do not create `llms\.txt`/);
  assert.match(skill, /source-available/);
  assert.doesNotMatch(skill, /Gutendocs is (an? )?open[- ]source/i);
});

test('skill documents the exact CLI surface from live gutendocs --help', async () => {
  let helpOut = '';
  let helpErr = '';
  const code = await runCli(['--help'], {
    stdout: { write(chunk) { helpOut += String(chunk); } },
    stderr: { write(chunk) { helpErr += String(chunk); } },
  });
  assert.equal(code, 0, helpErr);
  assert.equal(helpErr, '');

  const commandsSection = /Commands:\n([\s\S]*?)\n\nOptions:/.exec(helpOut);
  assert.ok(commandsSection, 'gutendocs --help must list Commands');
  const helpCommands = commandsSection[1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = /^([a-z0-9-]+(?:\s+(?:\[[^\]]+\]|<[^>]+>|--[a-z0-9-]+(?:\s+[A-Z]+)?))*)\s+[A-Z]/.exec(line);
      assert.ok(m, `could not parse CLI command usage from --help line: ${line}`);
      return `gutendocs ${m[1]}`;
    });
  assert.ok(helpCommands.length >= 4, 'expected at least init, edit, build, deploy in --help');

  const bashFence = fences.find((fence) => fence.info === 'bash');
  assert.ok(bashFence, 'SKILL.md must include a bash CLI workflow block');
  const documentedCommands = bashFence.body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  assert.deepEqual(documentedCommands, helpCommands, 'SKILL.md CLI commands must match live gutendocs --help exactly');
});

test('skill is included in the npm package files', () => {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output);
  const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(pack && Array.isArray(pack.files), 'npm pack --dry-run --json must return package files');
  const files = pack.files.map((entry) => entry.path);
  assert.ok(files.includes('skills/gutendocs/SKILL.md'), `npm pack must include the skill, got: ${files.join(', ')}`);
});

test('gutendocs init scaffolds the bundled skill and preserves a customized skill', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-init-'));
  try {
    const stdout = { write() {} };
    const stderr = { write() {} };
    const code = await runCli(['init', 'site'], { cwd: dir, stdout, stderr });
    assert.equal(code, 0);
    const scaffolded = path.join(dir, 'site', '.agents', 'skills', 'gutendocs', 'SKILL.md');
    assert.equal(readFileSync(scaffolded, 'utf8'), skill);

    const customized = `${skill}\nLocal project note.\n`;
    writeFileSync(scaffolded, customized, 'utf8');
    let rerunOut = '';
    const again = await runCli(['init'], {
      cwd: path.join(dir, 'site'),
      stdout: { write(chunk) { rerunOut += String(chunk); } },
      stderr,
    });
    assert.equal(again, 0);
    assert.equal(readFileSync(scaffolded, 'utf8'), customized, 'init must not overwrite a customized skill');
    assert.match(rerunOut, /Preserved:.*\.agents\/skills\/gutendocs\/SKILL\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('safe skill update compares against a separate empty project without touching or losing customizations', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-update-'));
  const silent = { write() {} };
  try {
    const workingDir = path.join(dir, 'working-project');
    assert.equal(await runCli(['init', 'working-project'], { cwd: dir, stdout: silent, stderr: silent }), 0);

    const workingSkillPath = path.join(workingDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    const localNote = '## Local project instructions\n\nAlways use British English in customer-facing guides.\n';
    const olderCustomizedSkill = `---
name: gutendocs
description: Older bundled Gutendocs skill description for testing non-destructive updates.
---

# Gutendocs

Run \`gutendocs build\` after edits.

${localNote}`;
    writeFileSync(workingSkillPath, olderCustomizedSkill, 'utf8');

    const snapshotProject = () =>
      Object.fromEntries(
        listFilesRecursive(workingDir).map((rel) => [rel, readFileSync(path.join(workingDir, ...rel.split('/')), 'utf8')]),
      );
    const beforeComparison = snapshotProject();

    // 1. Compare against a separate empty project outside workingDir, then abandon the comparison.
    const compareAbandonDir = path.join(dir, 'compare-abandon');
    assert.equal(await runCli(['init', 'compare-abandon'], { cwd: dir, stdout: silent, stderr: silent }), 0);
    const compareAbandonSkillPath = path.join(compareAbandonDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    assert.equal(readFileSync(compareAbandonSkillPath, 'utf8'), skill, 'separate empty project must receive current bundled skill');
    assert.notEqual(readFileSync(compareAbandonSkillPath, 'utf8'), readFileSync(workingSkillPath, 'utf8'));

    rmSync(compareAbandonDir, { recursive: true, force: true });
    assert.deepEqual(
      snapshotProject(),
      beforeComparison,
      'abandoning the separate-project comparison must leave the working project completely unchanged',
    );

    // 2. Compare again, back up the local customized skill, adopt chosen updates while retaining local instructions.
    const compareUpdateDir = path.join(dir, 'compare-update');
    assert.equal(await runCli(['init', 'compare-update'], { cwd: dir, stdout: silent, stderr: silent }), 0);
    const freshBundledSkill = readFileSync(
      path.join(compareUpdateDir, '.agents', 'skills', 'gutendocs', 'SKILL.md'),
      'utf8',
    );
    assert.equal(freshBundledSkill, skill);

    const backupPath = path.join(dir, 'SKILL.local-backup.md');
    writeFileSync(backupPath, readFileSync(workingSkillPath, 'utf8'), 'utf8');
    const mergedSkill = `${freshBundledSkill.trimEnd()}\n\n${localNote}`;
    writeFileSync(workingSkillPath, mergedSkill, 'utf8');
    rmSync(compareUpdateDir, { recursive: true, force: true });

    const finalInstalled = readFileSync(workingSkillPath, 'utf8');
    assert.equal(readFileSync(backupPath, 'utf8'), olderCustomizedSkill, 'backup must retain the pre-update customized skill');
    assert.ok(finalInstalled.includes(localNote), 'project-specific local instructions must survive the update');
    assert.match(finalInstalled, /leave that unrelated file untouched/i, 'chosen upstream guardrail update must be present');

    // Updated skill must remain valid for Agent Skills discovery.
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(finalInstalled);
    assert.ok(fmMatch, 'updated customized skill must keep valid YAML frontmatter');
    const parsedFm = parseYaml(fmMatch[1]);
    assert.deepEqual(Object.keys(parsedFm).sort(), ['description', 'name']);
    assert.equal(parsedFm.name, 'gutendocs');
    assert.ok(typeof parsedFm.description === 'string' && parsedFm.description.trim().length >= 40);

    // Re-running init in the working project must continue to preserve the updated customized skill.
    let rerunOut = '';
    assert.equal(
      await runCli(['init'], {
        cwd: workingDir,
        stdout: { write(chunk) { rerunOut += String(chunk); } },
        stderr: silent,
      }),
      0,
    );
    assert.equal(readFileSync(workingSkillPath, 'utf8'), finalInstalled);
    assert.match(rerunOut, /Preserved:.*\.agents\/skills\/gutendocs\/SKILL\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill guardrails preserve unrelated files, stop at dry-run, clarify sibling placement, and avoid host leaks', () => {
  assert.doesNotMatch(skill, /fix every error/i, 'skill must not tell agents to fix every unrelated build error');
  assert.doesNotMatch(skill, /fix all errors/i, 'skill must not tell agents to fix all unrelated build errors');
  assert.match(
    skill,
    /unrelated file[\s\S]*?(?:untouched|without modifying)/i,
    'skill must explicitly instruct leaving unrelated files untouched on pre-existing build errors',
  );
  assert.match(
    skill,
    /--dry-run[\s\S]*?(?:stop|expressly asks to publish)/i,
    'skill must instruct stopping at --dry-run during release preparation unless expressly asked to publish',
  );
  assert.match(
    skill,
    /--delete[\s\S]*?prior tracked deployment state/i,
    'skill must document that --delete requires prior tracked deployment state',
  );
  assert.match(
    skill,
    /parent:\s*null[\s\S]*?top-level sibling/i,
    'skill must clarify setting parent: null for top-level sibling pages under docs/pages/',
  );
  assert.doesNotMatch(skill, /"host":\s*"hetzner"/i, 'skill must not contain project-specific hetzner host placeholders');
});

test('every config example in the skill validates with loadConfig/validateConfig', () => {
  const jsonBlocks = fences.filter((fence) => fence.info === 'json');
  assert.ok(jsonBlocks.length >= 2, 'skill must show a minimal and a full gutendocs.json example');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-config-'));
  try {
    for (const [index, block] of jsonBlocks.entries()) {
      const parsed = JSON.parse(block.body);
      const config = validateConfig(parsed, { projectRoot: dir });
      assert.equal(config.version, 1);
      assert.equal(config.title, parsed.title);
      if (index === 0) {
        assert.deepEqual(Object.keys(parsed).sort(), ['title', 'version'], 'first config example must be minimal');
        writeFileSync(path.join(dir, 'gutendocs.json'), block.body, 'utf8');
        assert.equal(loadConfig(dir).title, parsed.title);
      }
    }
    const full = validateConfig(JSON.parse(jsonBlocks.at(-1).body), { projectRoot: dir });
    assert.equal(full.relativePaths.docs, 'docs');
    assert.equal(full.relativePaths.output, 'dist');
    assert.equal(full.postTypes.guides.type, 'guide');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every Markdown and directive example in the skill parses and round-trips', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-examples-'));
  try {
    writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Skill Examples' }), 'utf8');
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
    mkdirSync(path.join(dir, 'blocks'), { recursive: true });

    const config = loadConfig(dir);
    const registry = discoverBlocks({ blocks: config.paths.blocks });

    const markdownBlocks = fences.filter((fence) => fence.info === 'markdown');
    assert.ok(markdownBlocks.length >= 6, 'skill must contain runnable Markdown examples');
    const fullDocs = markdownBlocks.filter((fence) => fence.body.startsWith('---\n'));
    const fragments = markdownBlocks.filter((fence) => !fence.body.startsWith('---\n'));
    assert.ok(fullDocs.length >= 2, 'skill must show complete frontmatter documents');
    assert.ok(fragments.length >= 4, 'skill must show directive and fallback fragments');

    // Full documents are written as a real two-page tree: the first example is
    // the parent (getting-started) of the second (install).
    const docPaths = ['docs/pages/getting-started.md', 'docs/pages/install.md'];
    const documents = fullDocs.map((fence, index) => {
      const docPath = docPaths[index] ?? `docs/pages/example-${index}.md`;
      const doc = parseDocument(Buffer.from(fence.body), { path: docPath, ...registry });
      assert.equal(serializeDocument(doc).toString(), fence.body, `full example ${index} must round-trip byte-for-byte`);
      const absolute = path.join(dir, ...docPath.split('/'));
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, fence.body, 'utf8');
      return { path: docPath, metadata: doc.metadata, lines: doc.lines };
    });
    const tree = validateTree(documents, { docsRoot: config.relativePaths.docs, postTypes: config.postTypes });
    const install = tree.find((entry) => entry.stem === 'install');
    assert.equal(install.parent, 'getting-started');
    assert.equal(install.metadata.order, 10);
    assert.equal(install.metadata.status, 'publish');

    // Directive, table, link, and Gutenberg fallback fragments are wrapped in
    // a valid document and must parse and round-trip through the real registry.
    const parsedBlockNames = new Set();
    let verifiedInlineSinceParagraph = false;
    for (const [index, fragment] of fragments.entries()) {
      const source = `---\ntitle: Fragment ${index}\n---\n\n${fragment.body}`;
      const docPath = `docs/pages/fragment-${index}.md`;
      const doc = parseDocument(Buffer.from(source), { path: docPath, ...registry });
      assert.equal(serializeDocument(doc).toString(), source, `fragment ${index} must round-trip: ${fragment.body.slice(0, 60)}`);
      collectBlockNames(doc.tree, parsedBlockNames);
      if (fragment.body.includes('<!-- wp:paragraph -->') && fragment.body.includes('wp:gutendocs/since')) {
        assert.equal(doc.tree.children.length, 1, 'inline since example must stay a single top-level paragraph block');
        assert.equal(doc.tree.children[0].name, 'core/paragraph');
        assert.ok(
          doc.tree.children[0].children.some((child) => child.name === 'gutendocs/since'),
          'inline since block must remain nested inside core/paragraph',
        );
        verifiedInlineSinceParagraph = true;
      }
    }

    assert.ok(verifiedInlineSinceParagraph, 'skill must include a fenced inline since paragraph example');
    for (const blockName of [
      'gutendocs/callout',
      'gutendocs/tabs',
      'gutendocs/tab',
      'gutendocs/code',
      'gutendocs/steps',
      'gutendocs/cards',
      'gutendocs/card',
      'gutendocs/since',
    ]) {
      assert.ok(
        parsedBlockNames.has(blockName),
        `parsed skill examples must cover built-in block ${blockName}, saw: ${[...parsedBlockNames].join(', ')}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'skill runnable examples build end-to-end with the real gutendocs build CLI',
  { timeout: 180_000 },
  async (t) => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-build-'));
    const dir = path.join(workDir, 'project');
    mkdirSync(dir, { recursive: true });
    try {
      const jsonBlocks = fences.filter((fence) => fence.info === 'json');
      const markdownBlocks = fences.filter((fence) => fence.info === 'markdown');
      const fullDocs = markdownBlocks.filter((fence) => fence.body.startsWith('---\n'));
      const fragments = markdownBlocks.filter((fence) => !fence.body.startsWith('---\n'));

      // Use the minimal gutendocs.json example directly from SKILL.md.
      writeFileSync(path.join(dir, 'gutendocs.json'), jsonBlocks[0].body, 'utf8');
      mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

      // Companion pages and diagram asset referenced by the skill's relative links.
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\n---\n\nWelcome to the skill verification site.\n',
        'utf8',
      );
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'configure.md'),
        '---\ntitle: Configure\n---\n\nConfigure your Gutendocs project.\n',
        'utf8',
      );
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'guide', 'install.md'),
        '---\ntitle: Guide Install\n---\n\nGuide installation steps.\n',
        'utf8',
      );
      const diagramPng = await sharp({
        create: { width: 960, height: 540, channels: 4, background: { r: 24, g: 72, b: 144, alpha: 1 } },
      })
        .png()
        .toBuffer();
      writeFileSync(path.join(dir, 'docs', 'pages', 'guide', 'architecture.png'), diagramPng);

      // Write full frontmatter examples from SKILL.md (getting-started + install).
      const fullDocPaths = ['docs/pages/getting-started.md', 'docs/pages/install.md'];
      const expectedRoutes = ['index.html', 'configure/index.html', 'guide/install/index.html'];
      for (const [index, fence] of fullDocs.entries()) {
        const rel = fullDocPaths[index] ?? `docs/pages/example-${index}.md`;
        writeFileSync(path.join(dir, ...rel.split('/')), fence.body, 'utf8');
        const routeStem = rel.replace(/^docs\/pages\//, '').replace(/\.md$/, '');
        expectedRoutes.push(`${routeStem}/index.html`);
      }

      // Write every Markdown, directive, and Gutenberg fallback fragment from SKILL.md.
      // Fragments using `../index.md` live inside `docs/pages/guide/` so relative links resolve cleanly.
      const fragmentHtmlPaths = [];
      for (const [index, fragment] of fragments.entries()) {
        const subdir = fragment.body.includes('../') ? 'guide' : '';
        const rel = subdir ? `docs/pages/${subdir}/fragment-${index}.md` : `docs/pages/fragment-${index}.md`;
        const source = `---\ntitle: Fragment ${index}\n---\n\n${fragment.body}`;
        writeFileSync(path.join(dir, ...rel.split('/')), source, 'utf8');
        const htmlRel = subdir ? `${subdir}/fragment-${index}/index.html` : `fragment-${index}/index.html`;
        expectedRoutes.push(htmlRel);
        fragmentHtmlPaths.push({ index, htmlRel, body: fragment.body });
      }

      const result = await runCliProcess(['build'], dir, { signal: t.signal });
      assert.equal(result.code, 0, `gutendocs build exited ${result.code}:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.doesNotMatch(
        result.stderr,
        /\b(?:warn|warning|error)\b|\x1b/i,
        `gutendocs build must emit zero warnings, errors, or ANSI escapes on non-TTY stderr, got:\n${result.stderr}`,
      );
      assert.match(result.stderr, /^==> Building /);
      assert.doesNotMatch(result.stdout, /\b(?:warn|warning|error)\b/i);
      assert.match(
        result.stdout,
        new RegExp(`Built ${expectedRoutes.length} pages, \\d+ assets?, indexed ${expectedRoutes.length} pages -> dist/`),
      );

      const distDir = path.join(dir, 'dist');
      assert.ok(existsSync(distDir), 'dist/ output directory must exist');

      // Every expected HTML route is rendered, has exactly one <h1>, and contains no backend leaks.
      for (const routeHtml of expectedRoutes) {
        const full = path.join(distDir, ...routeHtml.split('/'));
        assert.ok(existsSync(full), `expected rendered route ${routeHtml}`);
        const html = readFileSync(full, 'utf8');
        assert.doesNotMatch(html, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);
        const ast = parse5.parse(html);
        const h1Count = findElements(ast, (node) => node.tagName === 'h1').length;
        assert.equal(h1Count, 1, `rendered route ${routeHtml} must have exactly one <h1>, found ${h1Count}`);
      }

      // Verify rendered output for key skill examples: links, responsive image, table, blocks, inline since, fallback.
      const renderedFragments = fragmentHtmlPaths.map((entry) => ({
        ...entry,
        html: readFileSync(path.join(distDir, ...entry.htmlRel.split('/')), 'utf8'),
      }));
      const combinedFragmentHtml = renderedFragments.map((entry) => entry.html).join('\n');

      const assetsFragment = renderedFragments.find((entry) => entry.body.includes('./architecture.png'));
      assert.ok(assetsFragment, 'skill must include the architecture.png example');
      assert.match(assetsFragment.html, /href="\.\.\/install\/"/, 'relative ./install.md link must rewrite to ../install/');
      assert.match(assetsFragment.html, /href="\.\.\/\.\.\/"/, 'relative ../index.md link must rewrite to ../../');
      assert.match(assetsFragment.html, /assets\/architecture-[a-f0-9]+/, 'relative image must rewrite to dist/assets/');
      assert.match(assetsFragment.html, /<table\b/, 'pipe table must render as HTML table');

      const inlineSinceFragment = renderedFragments.find(
        (entry) => entry.body.includes('<!-- wp:paragraph -->') && entry.body.includes('wp:gutendocs/since'),
      );
      assert.ok(inlineSinceFragment, 'skill must include the inline since paragraph example');
      const inlineSinceAst = parse5.parse(inlineSinceFragment.html);
      const inlineSinceParagraphs = findElements(
        inlineSinceAst,
        (node) =>
          node.tagName === 'p' &&
          findElements(
            node,
            (child) =>
              child.tagName === 'span' &&
              (getAttr(child, 'class') || '').split(/\s+/).includes('wp-block-gutendocs-since'),
          ).length > 0,
      );
      assert.ok(
        inlineSinceParagraphs.length >= 1,
        'inline since example must render <span class="wp-block-gutendocs-since"> inside <p>',
      );

      for (const expectedClass of [
        'wp-block-gutendocs-callout',
        'wp-block-gutendocs-tabs',
        'wp-block-gutendocs-code',
        'wp-block-gutendocs-steps',
        'wp-block-gutendocs-cards',
        'wp-block-gutendocs-card',
        'wp-block-gutendocs-since',
        'wp-block-group',
      ]) {
        assert.ok(
          combinedFragmentHtml.includes(expectedClass),
          `built HTML must include rendered ${expectedClass} markup`,
        );
      }

      // Verify assets and Pagefind search index are emitted.
      const emittedFiles = listFilesRecursive(distDir);
      assert.ok(
        emittedFiles.some((f) => /^assets\/architecture-[a-f0-9]+/.test(f)),
        'dist/assets/ must include processed architecture image',
      );
      assert.ok(emittedFiles.includes('pagefind/pagefind.js'), 'Pagefind JS entrypoint must be emitted');
      assert.ok(
        emittedFiles.some((f) => f.startsWith('pagefind/') && f.endsWith('.json')),
        'Pagefind index metadata must be emitted',
      );

      // Verify zero forbidden outputs (.md, llms.txt, llms-full.txt, .gutendocs).
      assert.equal(emittedFiles.some((f) => f.endsWith('.md')), false, 'dist/ must contain zero .md files');
      assert.equal(
        emittedFiles.some((f) => /(?:^|\/)llms(?:-full)?\.txt$/i.test(f)),
        false,
        'dist/ must contain zero llms.txt or llms-full.txt files',
      );
      assert.equal(
        emittedFiles.some((f) => f.includes('.gutendocs')),
        false,
        'dist/ must not expose .gutendocs runtime files',
      );

      // Verify gutendocs deploy --dry-run --skip-build works with the skill's folder deploy target.
      const fullConfigExample = JSON.parse(jsonBlocks.at(-1).body);
      const minimalWithDeploy = {
        ...JSON.parse(jsonBlocks[0].body),
        deploy: fullConfigExample.deploy,
      };
      writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify(minimalWithDeploy, null, 2), 'utf8');
      const deployDryRun = await runCliProcess(['deploy', '--dry-run', '--skip-build'], dir, { signal: t.signal });
      assert.equal(
        deployDryRun.code,
        0,
        `gutendocs deploy --dry-run --skip-build exited ${deployDryRun.code}:\nstdout:\n${deployDryRun.stdout}\nstderr:\n${deployDryRun.stderr}`,
      );
      assert.doesNotMatch(
        deployDryRun.stderr,
        /\b(?:warn|warning|error)\b|\x1b/i,
        `deploy dry-run must emit zero warnings, errors, or ANSI escapes on non-TTY stderr, got:\n${deployDryRun.stderr}`,
      );
      assert.match(deployDryRun.stderr, /^==> Dry-run deploy /);
      assert.equal(
        existsSync(path.join(workDir, 'site')),
        false,
        'deploy --dry-run must not write files to destination',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
