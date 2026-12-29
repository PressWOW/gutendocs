import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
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
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { discoverBlocks } from '../../src/blocks/index.js';
import { installGlobalSkill, resolveUserHome } from '../../src/cli/commands/skill.js';
import { runCli } from '../../src/cli/index.js';
import { loadConfig, validateConfig } from '../../src/config/index.js';
import { parseDocument, serializeDocument } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'gutendocs');
const LOCAL_SKILL_NOTICE_RE = /\.agents\/skills\/gutendocs.*takes precedence/i;

async function runSkill(args, { cwd, env }) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    cwd,
    env,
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
    else if (entry.isFile() || entry.isSymbolicLink()) acc.push(rel);
  }
  return acc.sort();
}

export function extractFences(markdown, label) {
  const fences = [];
  let open = null;
  for (const line of markdown.split('\n')) {
    if (!open) {
      const match = /^(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (match) open = { marker: match[1], info: match[2].trim(), lines: [] };
    } else if (line.startsWith(open.marker) && /^(`{3,}|~{3,})\s*$/.test(line)) {
      fences.push({ info: open.info, body: `${open.lines.join('\n')}\n` });
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  assert.equal(open, null, `${label} must not contain an unclosed fenced block`);
  return fences;
}

const BUNDLED_FILES = listFilesRecursive(SKILL_DIR);
const SKILL_DOCS = BUNDLED_FILES.map((rel) => ({
  rel,
  abs: path.join(SKILL_DIR, ...rel.split('/')),
  text: readFileSync(path.join(SKILL_DIR, ...rel.split('/')), 'utf8'),
}));

test('bundled skill ships SKILL.md and reference Markdown files with valid frontmatter, package export, and no internal leaks', () => {
  assert.ok(BUNDLED_FILES.includes('SKILL.md'), 'skills/gutendocs/ must ship SKILL.md');
  for (const rel of BUNDLED_FILES) {
    assert.ok(
      rel === 'SKILL.md' || /^references\/[a-z0-9-]+\.md$/.test(rel),
      `skills/gutendocs/ must contain only SKILL.md and references/*.md (no scripts or extra files), saw: ${rel}`,
    );
    const stat = lstatSync(path.join(SKILL_DIR, ...rel.split('/')));
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, `bundled skill file ${rel} must be a non-empty regular file`);
  }

  // package.json exports skills/ (full npm pack tarball verification runs in tests/baseline.test.js)
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('skills/'), 'package.json files must include skills/');

  // Agent Skills frontmatter
  const skill = SKILL_DOCS.find((d) => d.rel === 'SKILL.md').text;
  const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  assert.ok(fmMatch, 'SKILL.md must start with YAML frontmatter');
  const frontmatter = parseYaml(fmMatch[1]);
  assert.deepEqual(Object.keys(frontmatter).sort(), ['description', 'name']);
  assert.equal(frontmatter.name, 'gutendocs');
  assert.ok(typeof frontmatter.description === 'string' && frontmatter.description.trim().length > 0);
  assert.ok(!/^name:\s*["']/m.test(fmMatch[1]), 'name should be a plain scalar');

  // Internal leak guardrails across all bundled skill files
  for (const doc of SKILL_DOCS) {
    assert.doesNotMatch(doc.text, /"host":\s*"hetzner"/i, `${doc.rel} must not contain hetzner placeholders`);
    assert.doesNotMatch(doc.text, /\bGD-\d+\b/, `${doc.rel} must not contain internal ticket IDs`);
  }
});

test('every config, custom block, and Markdown example across SKILL.md and references/*.md validates and round-trips', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-examples-'));

  try {
    const allMarkdown = [];

    for (const doc of SKILL_DOCS) {
      const fences = extractFences(doc.text, doc.rel);
      const jsonFences = fences.filter((f) => f.info === 'json');
      const phpFence = fences.find((f) => f.info === 'php');
      const jsFence = fences.find((f) => f.info === 'js');
      const cssFence = fences.find((f) => f.info === 'css');

      for (const block of jsonFences) {
        const parsed = JSON.parse(block.body);
        if (parsed.apiVersion && typeof parsed.name === 'string') {
          // Worked custom block example: install into blocks/<slug>/, lint PHP, validate JS syntax
          const slug = parsed.gutendocs?.directive || parsed.name.split('/')[1];
          const blockDir = path.join(dir, 'blocks', slug);
          mkdirSync(blockDir, { recursive: true });
          writeFileSync(path.join(blockDir, 'block.json'), block.body, 'utf8');
          if (phpFence) {
            const phpPath = path.join(blockDir, 'render.php');
            writeFileSync(phpPath, phpFence.body, 'utf8');
            assert.match(execFileSync('php', ['-l', phpPath], { encoding: 'utf8' }), /No syntax errors detected/);
          }
          if (jsFence) {
            assert.doesNotThrow(() => new Function(jsFence.body), `${doc.rel}: worked editor.js must be valid JS`);
            writeFileSync(path.join(blockDir, 'editor.js'), jsFence.body, 'utf8');
          }
          if (cssFence) {
            writeFileSync(path.join(blockDir, 'style.css'), cssFence.body, 'utf8');
          }
        } else if (parsed.version === 1) {
          const config = validateConfig(parsed, { projectRoot: dir });
          assert.equal(config.version, 1);
          assert.equal(config.siteTitle, parsed.siteTitle);
          writeFileSync(path.join(dir, 'gutendocs.json'), block.body, 'utf8');
          assert.equal(loadConfig(dir).siteTitle, parsed.siteTitle);
        }
      }

      for (const md of fences.filter((f) => f.info === 'markdown')) {
        allMarkdown.push({ rel: doc.rel, body: md.body });
      }
    }

    const registry = discoverBlocks({ blocks: path.join(dir, 'blocks') });

    for (const [index, fragment] of allMarkdown.entries()) {
      const source = fragment.body.startsWith('---\n')
        ? fragment.body
        : `---\ntitle: Example ${index}\n---\n\n${fragment.body}`;
      const parsed = parseDocument(Buffer.from(source), { path: `docs/pages/example-${index}.md`, ...registry });
      assert.equal(
        serializeDocument(parsed).toString(),
        source,
        `${fragment.rel} Markdown example ${index} must round-trip byte-for-byte:\n${fragment.body.slice(0, 120)}`,
      );
      if (fragment.body.includes('<!-- wp:paragraph -->') && fragment.body.includes('wp:gutendocs/since')) {
        assert.equal(parsed.tree.children.length, 1);
        assert.equal(parsed.tree.children[0].name, 'core/paragraph');
        assert.match(parsed.tree.children[0].parts.join(''), /<span class="gd-since-inline">[^<]+<\/span>/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gutendocs skill install --global installs all bundled files idempotently outside any project, preserves custom files, and warns on project-local skills without deleting them', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-global-'));
  const homeDir = path.join(root, 'home');
  const outsideCwd = path.join(root, 'not-a-project');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(outsideCwd, { recursive: true });
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  const bundledBytes = new Map(BUNDLED_FILES.map((rel) => [rel, readFileSync(path.join(SKILL_DIR, ...rel.split('/')))]));

  try {
    // 1. Real CLI subprocess install outside any project installs every bundled file verbatim
    const subOut = execFileSync(process.execPath, [CLI_ENTRY, 'skill', 'install', '--global'], {
      cwd: outsideCwd,
      env,
      encoding: 'utf8',
    });
    const targetDir = path.join(homeDir, '.agents', 'skills', 'gutendocs');
    assert.deepEqual(listFilesRecursive(targetDir), BUNDLED_FILES);
    for (const [rel, expected] of bundledBytes) {
      assert.deepEqual(readFileSync(path.join(targetDir, ...rel.split('/'))), expected, `installed ${rel} bytes mismatch`);
    }
    assert.equal(existsSync(path.join(homeDir, '.gutendocs')), false);
    assert.equal(existsSync(path.join(outsideCwd, '.gutendocs')), false);
    assert.equal(existsSync(path.join(outsideCwd, '.agents')), false);
    assert.doesNotMatch(subOut, LOCAL_SKILL_NOTICE_RE);

    // 2. Repeat install skips identical files (same inode), atomically updates changed files, preserves custom files/subfolders
    const customFile = path.join(targetDir, 'custom-notes.md');
    const customNested = path.join(targetDir, 'custom', 'checklist.md');
    mkdirSync(path.dirname(customNested), { recursive: true });
    writeFileSync(customFile, '# My custom notes\n', 'utf8');
    writeFileSync(customNested, '- keep me\n', 'utf8');

    const refRel = BUNDLED_FILES.find((rel) => rel.startsWith('references/'));
    assert.ok(refRel, 'expected at least one bundled reference file');
    const refInoBefore = lstatSync(path.join(targetDir, ...refRel.split('/'))).ino;
    writeFileSync(path.join(targetDir, 'SKILL.md'), '# Outdated bundled copy\n', 'utf8');
    assert.equal((await runSkill(['skill', 'install', '--global'], { cwd: outsideCwd, env })).code, 0);
    assert.deepEqual(readFileSync(path.join(targetDir, 'SKILL.md')), bundledBytes.get('SKILL.md'));
    assert.equal(lstatSync(path.join(targetDir, ...refRel.split('/'))).ino, refInoBefore);
    assert.equal(readFileSync(customFile, 'utf8'), '# My custom notes\n');
    assert.equal(readFileSync(customNested, 'utf8'), '- keep me\n');
    assert.deepEqual(
      listFilesRecursive(targetDir),
      [...BUNDLED_FILES, 'custom-notes.md', 'custom/checklist.md'].sort(),
    );
    assert.equal(existsSync(path.join(homeDir, '.gutendocs')), false);

    // 3. Dynamic folder walk installs nested bundled files automatically
    const dynamicHome = path.join(root, 'dynamic-home');
    const customBundled = path.join(root, 'custom-bundled');
    mkdirSync(dynamicHome, { recursive: true });
    mkdirSync(path.join(customBundled, 'references', 'extra'), { recursive: true });
    writeFileSync(path.join(customBundled, 'SKILL.md'), '# Dynamic skill\n', 'utf8');
    writeFileSync(path.join(customBundled, 'references', 'extra', 'guide.md'), '# Extra ref\n', 'utf8');
    installGlobalSkill({ cwd: outsideCwd, env: { HOME: dynamicHome }, bundledSkillDir: customBundled });
    assert.deepEqual(listFilesRecursive(path.join(dynamicHome, '.agents', 'skills', 'gutendocs')), ['SKILL.md', 'references/extra/guide.md']);

    // 4. Project-local .agents/skills/gutendocs notice when cwd !== home (never modifies/deletes it)
    const projectWithLocal = path.join(root, 'repo-with-local-skill');
    const localSkillFile = path.join(projectWithLocal, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    mkdirSync(path.dirname(localSkillFile), { recursive: true });
    writeFileSync(localSkillFile, '# Local override\n', 'utf8');

    const resNotice = await runSkill(['skill', 'install', '--global'], { cwd: projectWithLocal, env });
    assert.equal(resNotice.code, 0);
    assert.equal(resNotice.stderr, '');
    assert.match(resNotice.stdout, LOCAL_SKILL_NOTICE_RE);
    assert.equal(readFileSync(localSkillFile, 'utf8'), '# Local override\n');

    // 5. Running inside <home> itself suppresses the project-local notice
    const resHome = await runSkill(['skill', 'install', '--global'], { cwd: homeDir, env });
    assert.equal(resHome.code, 0);
    assert.doesNotMatch(resHome.stdout, LOCAL_SKILL_NOTICE_RE);

    // 6. Cross-platform home resolution precedence, fallbacks, and error rejection
    const winProfile = path.join(root, 'win-profile');
    const unixHome = path.join(root, 'unix-home');
    const fallbackHome = path.join(root, 'fallback-home');
    const fileNotDir = path.join(root, 'home-is-a-file');
    for (const d of [winProfile, unixHome, fallbackHome]) mkdirSync(d, { recursive: true });
    writeFileSync(fileNotDir, 'not a dir\n', 'utf8');

    assert.equal(resolveUserHome({ env: { USERPROFILE: winProfile, HOME: unixHome }, platform: 'win32', homedir: () => fallbackHome }), winProfile);
    assert.equal(resolveUserHome({ env: { HOME: unixHome }, platform: 'win32', homedir: () => fallbackHome }), unixHome);
    assert.equal(resolveUserHome({ env: { USERPROFILE: winProfile, HOME: unixHome }, platform: 'linux', homedir: () => fallbackHome }), unixHome);
    assert.equal(resolveUserHome({ env: { USERPROFILE: winProfile }, platform: 'linux', homedir: () => fallbackHome }), winProfile);
    assert.equal(resolveUserHome({ env: {}, platform: 'linux', homedir: () => fallbackHome }), fallbackHome);
    for (const badEnv of [{ HOME: '' }, { HOME: path.join(root, 'does-not-exist') }, { HOME: fileNotDir }]) {
      assert.throws(() => resolveUserHome({ env: badEnv, platform: 'linux', homedir: () => fallbackHome }), (err) => err?.stage === 'skill');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gutendocs skill rejects missing --global, bad args, missing/empty bundled skill, and symlink/path collisions before writing', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-errors-'));
  const cleanHome = path.join(root, 'clean-home');
  const outside = path.join(root, 'outside');
  mkdirSync(cleanHome, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sentinelFile = path.join(outside, 'sentinel.md');
  writeFileSync(sentinelFile, 'DO NOT TOUCH\n', 'utf8');

  try {
    // Missing --global and invalid CLI invocations exit 1 with clear usage hint and zero writes
    for (const badArgs of [
      ['skill'],
      ['skill', 'install'],
      ['skill', 'remove'],
      ['skill', 'install', '--global', '--global'],
      ['skill', 'install', '--local'],
    ]) {
      const res = await runSkill(badArgs, { cwd: root, env: { ...process.env, HOME: cleanHome, USERPROFILE: cleanHome } });
      assert.equal(res.code, 1, `expected exit 1 for ${JSON.stringify(badArgs)}`);
      assert.match(res.stderr, /Usage: gutendocs skill install --global/);
      assert.equal(existsSync(path.join(cleanHome, '.agents')), false);
    }

    // Missing, empty, or symlinked bundled skill source fails fast before creating ~/.agents/
    for (const [name, setup] of [
      ['missing-dir', () => {}],
      ['empty-skill', (d) => { mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, 'SKILL.md'), '   \n', 'utf8'); }],
      ['symlink-root-file', (d) => { mkdirSync(d, { recursive: true }); symlinkSync(sentinelFile, path.join(d, 'SKILL.md')); }],
      ['symlink-nested-file', (d) => {
        mkdirSync(path.join(d, 'references'), { recursive: true });
        writeFileSync(path.join(d, 'SKILL.md'), '# Valid\n', 'utf8');
        symlinkSync(sentinelFile, path.join(d, 'references', 'blocks.md'));
      }],
    ]) {
      const badBundled = path.join(root, `bundled-${name}`);
      setup(badBundled);
      assert.throws(
        () => installGlobalSkill({ cwd: root, env: { HOME: cleanHome, USERPROFILE: cleanHome }, bundledSkillDir: badBundled }),
        (err) => err?.stage === 'skill',
        `expected stage=skill failure for ${name}`,
      );
      assert.equal(existsSync(path.join(cleanHome, '.agents')), false);
    }

    // File/dir collisions and ancestor/leaf symlinks in target home fail before writing anything
    const danglingTarget = path.join(root, 'never-created');
    const refRel = BUNDLED_FILES.find((rel) => rel.startsWith('references/'));
    const refName = path.basename(refRel);
    const collisionCases = [
      ['file blocking .agents', (h) => writeFileSync(path.join(h, '.agents'), 'file', 'utf8'), true],
      ['file blocking references', (h) => { mkdirSync(path.join(h, '.agents', 'skills', 'gutendocs'), { recursive: true }); writeFileSync(path.join(h, '.agents', 'skills', 'gutendocs', 'references'), 'file', 'utf8'); }, true],
      ['dir blocking SKILL.md', (h) => mkdirSync(path.join(h, '.agents', 'skills', 'gutendocs', 'SKILL.md'), { recursive: true }), false],
      [`dir blocking ${refRel}`, (h) => mkdirSync(path.join(h, '.agents', 'skills', 'gutendocs', 'references', refName), { recursive: true }), true],
      ['symlinked .agents', (h) => symlinkSync(outside, path.join(h, '.agents')), true],
      ['symlinked .agents/skills', (h) => { mkdirSync(path.join(h, '.agents'), { recursive: true }); symlinkSync(outside, path.join(h, '.agents', 'skills')); }, true],
      ['symlinked .agents/skills/gutendocs', (h) => { mkdirSync(path.join(h, '.agents', 'skills'), { recursive: true }); symlinkSync(outside, path.join(h, '.agents', 'skills', 'gutendocs')); }, true],
      ['symlinked SKILL.md', (h) => { mkdirSync(path.join(h, '.agents', 'skills', 'gutendocs'), { recursive: true }); symlinkSync(sentinelFile, path.join(h, '.agents', 'skills', 'gutendocs', 'SKILL.md')); }, false],
      [`dangling symlink at ${refRel}`, (h) => { mkdirSync(path.join(h, '.agents', 'skills', 'gutendocs', 'references'), { recursive: true }); symlinkSync(danglingTarget, path.join(h, '.agents', 'skills', 'gutendocs', 'references', refName)); }, true],
    ];

    for (const [idx, [name, setup, checkNoSkillMd]] of collisionCases.entries()) {
      const h = path.join(root, `collision-home-${idx}`);
      mkdirSync(h, { recursive: true });
      setup(h);

      const res = await runSkill(['skill', 'install', '--global'], { cwd: root, env: { ...process.env, HOME: h, USERPROFILE: h } });
      assert.equal(res.code, 1, `expected exit 1 for ${name}`);
      assert.match(res.stderr, /Error \[skill\]/, `expected skill error for ${name}`);
      assert.equal(readFileSync(sentinelFile, 'utf8'), 'DO NOT TOUCH\n');
      assert.equal(existsSync(danglingTarget), false);
      for (const untouched of ['SKILL.md', 'skills', 'gutendocs']) {
        assert.equal(existsSync(path.join(outside, untouched)), false);
      }
      if (checkNoSkillMd) {
        const skillTarget = path.join(h, '.agents', 'skills', 'gutendocs', 'SKILL.md');
        assert.equal(existsSync(skillTarget), false, `must not write SKILL.md on ${name}`);
        assert.throws(() => lstatSync(skillTarget), (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR');
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
