import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { discoverBlocks, stageLightweightBlocks } from '../../src/blocks/index.js';
import { loadConfig, validateConfig } from '../../src/config/index.js';
import { runCli } from '../../src/cli/index.js';
import { parseDocument, serializeDocument, validateTree } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

function extractSection(markdown, heading) {
  const headingMatch = /^(#{1,6})\s+(.+)$/.exec(heading.trim());
  assert.ok(headingMatch, `invalid heading selector: ${heading}`);
  const targetLevel = headingMatch[1].length;
  const lines = markdown.split('\n');
  let openFence = null;
  let start = -1;
  let end = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!openFence) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        openFence = fenceMatch[1];
        continue;
      }
      if (start === -1) {
        if (line.trim() === heading.trim()) start = i;
      } else {
        const nextHeading = /^(#{1,6})\s+/.exec(line);
        if (nextHeading && nextHeading[1].length <= targetLevel) {
          end = i;
          break;
        }
      }
    } else if (line.startsWith(openFence) && /^(`{3,}|~{3,})\s*$/.test(line)) {
      openFence = null;
    }
  }

  assert.notEqual(start, -1, `SKILL.md must contain section "${heading}"`);
  return lines.slice(start, end).join('\n');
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

test('skill grounds product claims, keeps missing-fact drafts unlinked, and distinguishes check validation from factual accuracy', () => {
  assert.match(
    skill,
    /ground every documented product claim in evidence[\s\S]*?omit unsupported flags/i,
    'skill must require grounding product claims in evidence and omitting unsupported flags',
  );
  assert.match(
    skill,
    /essential product facts are missing,\s*ask the user before adding or editing public content[\s\S]*?leave existing published content untouched/i,
    'skill must ask before adding public content when essential facts are missing',
  );
  assert.match(
    skill,
    /explicitly asks for a draft[\s\S]*?`status: draft`[\s\S]*?unlinked from published pages/i,
    'skill must keep explicitly requested drafts at status: draft and unlinked from published pages',
  );
  assert.match(
    skill,
    /never write editorial questions, TODOs, placeholder notes/i,
    'skill must forbid editorial questions, TODOs, and placeholders in publishable pages',
  );
  assert.match(
    skill,
    /gutendocs check[\s\S]*?does not verify that documented product claims, commands, flags, or outputs are factually true/i,
    'skill workflow must distinguish gutendocs check validation from factual accuracy',
  );
  assert.match(
    skill,
    /do not treat a passing `gutendocs check` as proof that page content is factually accurate/i,
    'skill pitfalls must distinguish gutendocs check validation from factual accuracy',
  );
});

function extractMarkdownSection(markdown, heading) {
  const start = markdown.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `SKILL.md must contain section heading "${heading}"`);
  const bodyStart = start + heading.length + 2;
  const rest = markdown.slice(bodyStart);
  const nextHeading = rest.search(/\n##+ /);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

test('skill documents WordPress 7.2 theme and plugin compatibility, persistence, and static alternatives without stale pure-block requirements', () => {
  // Guard against stale wording implying user themes must be pure-block / PHP-free.
  assert.doesNotMatch(skill, /Project block themes/i, 'project structure must not restrict themes/ to block themes only');
  assert.doesNotMatch(skill, /keeping themes PHP-free/i, 'build output section must not imply user themes are PHP-free');
  assert.doesNotMatch(
    skill,
    /A theme is a WordPress block theme folder/i,
    'themes section must not restrict user themes to block themes only',
  );
  assert.doesNotMatch(
    skill,
    /use a pure[- ]block theme/i,
    'skill must not tell users they must use a pure-block theme',
  );

  const themesSection = extractMarkdownSection(skill, '### Themes: themes/<slug>/');
  const pluginsSection = extractMarkdownSection(skill, '### WordPress plugins: plugins/<slug>/');

  // Theme section: verified WordPress version, PHP boundary, theme types, precedence/preflight, slots/containers, head/modules, stock templates.
  assert.match(
    themesSection,
    /Theme compatibility is verified on WordPress `7\.2`/,
    'themes section must state verified WordPress 7.2 version',
  );
  assert.match(
    themesSection,
    /Only the bundled `gutendocs` theme and lightweight `blocks\/<slug>\/` blocks are PHP-free[^\n]*may contain PHP/,
    'themes section must distinguish PHP-free bundled theme and blocks/ from PHP-capable user themes',
  );
  assert.match(
    themesSection,
    /Supported theme types:[^\n]*block themes[^\n]*twentytwentyfive[^\n]*classic PHP themes[^\n]*hybrid themes[^\n]*parts\/\*\.html[^\n]*child themes[^\n]*Template:/,
    'themes section must cover block, stock core, classic PHP, hybrid, and child themes',
  );
  assert.match(
    themesSection,
    /themes\/<slug>\/style\.css` takes precedence[^\n]*malformed `themes\/<slug>` folder fails fast at discovery before WordPress starts[^\n]*missing stock theme or missing child parent `Template:` fails at WordPress bootstrap preflight[^\n]*pin `"wordpress"`/i,
    'themes section must distinguish discovery vs WordPress bootstrap preflight failures and document reproducibility',
  );
  assert.match(
    themesSection,
    /`data-gutendocs` slots \(`sidebar`, `toc`, `prev-next`, `search`\) are optional\./,
    'themes section must document optional data-gutendocs slots',
  );
  assert.match(
    themesSection,
    /Heading IDs and ToC inspect `\.gd-prose`, `\.wp-block-post-content`, `\.entry-content`, `<article>`, or `<main>` \(not `data-pagefind-body`\)\./,
    'themes section must list exact ToC/heading ID containers without conflating data-pagefind-body',
  );
  assert.match(
    themesSection,
    /Pagefind scopes indexing to `data-pagefind-body`, `article\.gd-article`, a non-nested `<article>`, or `<main>` \(not `\.entry-content`\), and ignores `<header>`, `<nav>`, `<aside>`, and `<footer>` outside that body container\./,
    'themes section must list exact Pagefind scoping and landmark ignore rules without conflating .entry-content',
  );
  assert.match(
    themesSection,
    /`<div>`-only templates without those containers skip automatic heading ID stamping and index the full `<body>`\./,
    'themes section must document div-only template fallback behavior',
  );
  assert.match(
    themesSection,
    /<link rel="pingback">[^\n]*stripped[^\n]*<link rel="profile" href="https:\/\/gmpg\.org\/xfn\/11">[^\n]*preserved[^\n]*<script type="importmap">[^\n]*<link rel="modulepreload">/,
    'themes section must document pingback stripping, profile preservation, and WP 7.2 importmap/modulepreload bundling',
  );
  assert.match(
    themesSection,
    /single\.html[^\n]*thin child theme or a project copy/,
    'themes section must document overriding stock single.html templates when they emit disallowed links',
  );

  // Plugin section: verified WordPress version, lifecycle, backend boundaries, persistence, and static alternatives.
  assert.match(
    pluginsSection,
    /Plugin compatibility is verified on WordPress `7\.2`/,
    'plugins section must state verified WordPress 7.2 version',
  );
  assert.match(
    pluginsSection,
    /`Plugin Name:` header within the first `8192` bytes[^\n]*`Requires Plugins:`[^\n]*`WP_Error`, `\\Throwable`, and fatal or exit failures/,
    'plugins section must document plugin header discovery, Requires Plugins ordering, and activation errors',
  );
  assert.match(
    pluginsSection,
    /Editor-controls plugins:[^\n]*`enqueue_block_editor_assets`, `add_menu_page`, and `add_options_page`[^\n]*`dist\/`/,
    'plugins section must document editor-controls plugins',
  );
  assert.match(
    pluginsSection,
    /Build-time rendering plugins:[^\n]*`add_shortcode`[^\n]*`render_callback` or `render\.php`[^\n]*`the_content` and `render_block`/,
    'plugins section must document build-time rendering plugins',
  );
  assert.match(
    pluginsSection,
    /Local or site URLs targeting `\/wp-admin\/`, `admin-ajax\.php`, `\/wp-json\/`, `\?rest_route=`, `wp-login\.php`, `xmlrpc\.php`, or `wp-comments-post\.php` \(across links, forms, `formaction`, `src`, `poster`, and `data`\) and external `<form action="https:\/\/\.\.\.">` submissions are rejected at build time; ordinary external hyperlinks remain allowed\.[^\n]*fetch\('\/wp-json\/\.\.\.'\)[^\n]*`404`/,
    'plugins section must specify local/site backend URL attributes, allow external hyperlinks, and distinguish JS 404 after deploy',
  );
  assert.match(
    pluginsSection,
    /Only repository files \(`docs\/`, `gutendocs\.json`, `themes\/`, `plugins\/`, `blocks\/`, and staged media[^\n]*`wp_options`, Customizer `theme_mods`, Site Editor DB overrides, WordPress menus, and widgets\) reset every session/,
    'plugins section must document repository persistence vs per-session database reset',
  );
  assert.match(
    pluginsSection,
    /Pagefind \(`data-gutendocs="search"`\)[^\n]*<a href="https:\/\/\.\.\.">[^\n]*external discussions[^\n]*static host or edge[^\n]*commit files/,
    'plugins section must document practical static alternatives for server features',
  );
});

test('every config example in the skill validates with loadConfig/validateConfig', () => {
  const configSection = extractSection(skill, '## Configuration: gutendocs.json');
  const jsonBlocks = extractFences(configSection).filter((fence) => fence.info === 'json');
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

test('custom block examples in the skill discover, auto-discover assets, override/opt-out, and stage cleanly', () => {
  assert.doesNotMatch(skill, /\bGD-\d+\b/, 'SKILL.md must not contain internal ticket IDs');
  assert.doesNotMatch(skill, /—/, 'SKILL.md must not contain em dashes');

  const section = extractSection(skill, '### Custom blocks: blocks/<slug>/');
  const sectionFences = extractFences(section);
  const jsonBlocks = sectionFences.filter((fence) => fence.info === 'json');
  const jsBlocks = sectionFences.filter((fence) => fence.info === 'js');
  assert.ok(jsonBlocks.length >= 2, 'custom blocks section must include minimal and override/opt-out JSON examples');
  assert.ok(jsBlocks.length >= 1, 'custom blocks section must include a copyable editor.js example');

  const minimalManifest = JSON.parse(jsonBlocks[0].body);
  assert.equal(Object.hasOwn(minimalManifest, '$schema'), false, 'minimal block.json must not require $schema');
  assert.equal(Object.hasOwn(minimalManifest, 'editorScript'), false, 'minimal block.json must omit editorScript');
  assert.equal(Object.hasOwn(minimalManifest, 'style'), false, 'minimal block.json must omit style');
  assert.equal(Object.hasOwn(minimalManifest, 'viewScript'), false, 'minimal block.json must omit viewScript');
  assert.equal(minimalManifest.gutendocs?.version, 1);
  assert.equal(minimalManifest.gutendocs?.directive, 'hint');

  const overrideManifest = JSON.parse(jsonBlocks[1].body);
  assert.equal(overrideManifest.editorScript, 'file:./js/edit.js');
  assert.deepEqual(overrideManifest.style, ['file:./css/base.css', 'file:./css/hint.css']);
  assert.deepEqual(overrideManifest.viewScript, []);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-blocks-'));
  try {
    // 1. Minimal one-file block with only block.json + editor.js auto-discovers editorScript and stages cleanly.
    const minimalBlocksRoot = path.join(dir, 'minimal-blocks');
    const hintDir = path.join(minimalBlocksRoot, 'hint');
    mkdirSync(hintDir, { recursive: true });
    writeFileSync(path.join(hintDir, 'block.json'), jsonBlocks[0].body, 'utf8');
    writeFileSync(path.join(hintDir, 'editor.js'), jsBlocks[0].body, 'utf8');

    const minimalRegistry = discoverBlocks({ blocks: minimalBlocksRoot });
    const minimalPlugin = minimalRegistry.blocks.get('demo/hint');
    assert.ok(minimalPlugin, 'minimal block example must be discovered');
    assert.equal(minimalPlugin.mappingSource, 'inline');
    assert.equal(minimalPlugin.metadata.editorScript, 'file:./editor.js');
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'style'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'viewScript'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'gutendocs'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, '$schema'), false);
    assert.ok(minimalRegistry.directives.has('hint'));

    const stagedMinimalDir = path.join(dir, 'staged-minimal');
    const [stagedMinimal] = stageLightweightBlocks(
      [{ slug: 'hint', name: minimalPlugin.name, dirPath: hintDir, metadata: minimalPlugin.metadata }],
      stagedMinimalDir,
    );
    const stagedMinimalJson = JSON.parse(readFileSync(stagedMinimal.manifestPath, 'utf8'));
    assert.equal(stagedMinimalJson.editorScript, 'file:./editor.js');
    assert.equal(Object.hasOwn(stagedMinimalJson, 'gutendocs'), false);
    assert.equal(readFileSync(path.join(hintDir, 'block.json'), 'utf8'), jsonBlocks[0].body);

    // 2. Adding style.css and view.js alongside block.json and editor.js auto-discovers both without editing block.json.
    writeFileSync(path.join(hintDir, 'style.css'), '.wp-block-demo-hint { padding: 1rem; }\n', 'utf8');
    writeFileSync(path.join(hintDir, 'view.js'), 'document.querySelectorAll(".wp-block-demo-hint");\n', 'utf8');
    const autoAssetRegistry = discoverBlocks({ blocks: minimalBlocksRoot });
    const autoAssetPlugin = autoAssetRegistry.blocks.get('demo/hint');
    assert.equal(autoAssetPlugin.metadata.style, 'file:./style.css');
    assert.equal(autoAssetPlugin.metadata.viewScript, 'file:./view.js');

    // 3. Explicit overrides and [] opt-out work even when view.js exists in the block root.
    const overrideBlocksRoot = path.join(dir, 'override-blocks');
    const overrideDir = path.join(overrideBlocksRoot, 'hint');
    mkdirSync(path.join(overrideDir, 'js'), { recursive: true });
    mkdirSync(path.join(overrideDir, 'css'), { recursive: true });
    writeFileSync(path.join(overrideDir, 'block.json'), jsonBlocks[1].body, 'utf8');
    writeFileSync(path.join(overrideDir, 'js', 'edit.js'), jsBlocks[0].body, 'utf8');
    writeFileSync(path.join(overrideDir, 'css', 'base.css'), '.wp-block-demo-hint { display: block; }\n', 'utf8');
    writeFileSync(path.join(overrideDir, 'css', 'hint.css'), '.wp-block-demo-hint { border: 1px solid; }\n', 'utf8');
    writeFileSync(path.join(overrideDir, 'view.js'), 'console.log("opted out");\n', 'utf8');

    const overrideRegistry = discoverBlocks({ blocks: overrideBlocksRoot });
    const overridePlugin = overrideRegistry.blocks.get('demo/hint');
    assert.ok(overridePlugin, 'override/opt-out block example must be discovered');
    assert.equal(overridePlugin.files.editorScript, path.join(overrideDir, 'js', 'edit.js'));
    assert.deepEqual(overridePlugin.files.style, [
      path.join(overrideDir, 'css', 'base.css'),
      path.join(overrideDir, 'css', 'hint.css'),
    ]);
    assert.equal(overridePlugin.files.viewScript, undefined);
    assert.deepEqual(overridePlugin.metadata.viewScript, []);
    assert.equal(overridePlugin.renderPlan?.tag, 'aside');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify required custom-block conventions and guardrails are documented.
  assert.match(section, /style\.css[\s\S]*?view\.js/);
  assert.match(section, /"editorScript":\s*\[\]`?\s+is rejected/);
  assert.match(section, /formerly undeclared `style\.css` and `view\.js`[\s\S]*?`\[\]`/i);
  assert.match(section, /both inline `"gutendocs"`[\s\S]*?sibling `gutendocs\.json`/i);
  assert.match(section, /never overload WordPress root `"render"`[\s\S]*?`"version"`/i);
  assert.match(section, /project-level `gutendocs\.json`[\s\S]*?untouched/i);
  assert.match(section, /existing two-file blocks[\s\S]*?markup-only blocks[\s\S]*?unchanged/i);
  assert.match(section, /src\/blocks\/block\.schema\.json/);
  assert.match(section, /strips `"gutendocs"` and `"\$schema"`[\s\S]*?leaves source files untouched/i);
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
