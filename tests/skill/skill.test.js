import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { buildPostContent, discoverBlocks, stageLightweightBlocks } from '../../src/blocks/index.js';
import { loadConfig, validateConfig } from '../../src/config/index.js';
import { KNOWN_PRIOR_BUNDLED_SKILL_SHA256, refreshBundledSkill } from '../../src/cli/commands/init.js';
import { runCli } from '../../src/cli/index.js';
import { parseDocument, serializeDocument, validateTree } from '../../src/content/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'gutendocs', 'SKILL.md');
const skill = readFileSync(SKILL_PATH, 'utf8');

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

test('skill obeys policy and leak guardrails (no llms.txt twins, CC0-1.0 notice, no internal host or ticket IDs)', () => {
  for (const line of skill.split('\n')) {
    if (/llms(-full)?\.txt|\.md` output twins/.test(line)) {
      assert.match(line, /do not|never/i, `excluded output may only appear as a prohibition: ${line}`);
    }
    if (/\bgutendocs\s+deploy\b/i.test(line)) {
      assert.match(line, /removed|do not|never/i, `retired deploy reference must note removal: ${line}`);
    }
  }
  assert.doesNotMatch(skill, /build-manifest\.json/i, 'SKILL.md must not reference removed build-manifest.json');
  assert.match(skill, /CC0 1\.0 Universal/);
  assert.match(skill, /CC0-1\.0/);
  assert.doesNotMatch(skill, /Business Source License 1\.1|\bBSL 1\.1\b|source-available/i);
  assert.doesNotMatch(skill, /"host":\s*"hetzner"/i, 'skill must not contain project-specific hetzner host placeholders');
  assert.doesNotMatch(skill, /\bGD-\d+\b/, 'SKILL.md must not contain internal ticket IDs');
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
  assert.equal(helpCommands.length, 6, 'expected exactly 6 commands (init, edit, check, build, preview, update-wordpress) in --help');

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

test('skill Workflow #2 allows requested extension/config files and points to Custom blocks', () => {
  const workflowSection = extractSection(skill, '## Workflow');
  const step2Match = /^2\.\s+(.+)$/m.exec(workflowSection);
  assert.ok(step2Match, '## Workflow must contain step 2');
  const step2 = step2Match[1];
  assert.match(step2, /`paths\.docs`/);
  assert.match(step2, /`blocks\/`/);
  assert.match(step2, /`themes\/`/);
  assert.match(step2, /`plugins\/`/);
  assert.match(step2, /`gutendocs\.json`/);
  assert.match(step2, /### Custom blocks: blocks\/<slug>\//);
});

test('gutendocs init scaffolds the bundled skill, auto-refreshes known prior digests, and preserves a customized skill', async () => {
  const priorBundledSha = 'f56d7cfc01e2a55ba9be83a03feb8c55a1255937eec96ddd44702a53dd577fbf';
  const currentSha = createHash('sha256').update(Buffer.from(skill, 'utf8')).digest('hex');
  assert.equal(
    KNOWN_PRIOR_BUNDLED_SKILL_SHA256.has(priorBundledSha),
    true,
    'KNOWN_PRIOR_BUNDLED_SKILL_SHA256 must contain the pre-edit bundled SKILL.md SHA-256',
  );
  assert.notEqual(currentSha, priorBundledSha, 'updated SKILL.md digest must differ from prior bundled SHA-256');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-init-'));
  try {
    const stdout = { write() {} };
    const stderr = { write() {} };
    const code = await runCli(['init', 'site'], { cwd: dir, stdout, stderr });
    assert.equal(code, 0);
    const siteDir = path.join(dir, 'site');
    const scaffolded = path.join(siteDir, '.agents', 'skills', 'gutendocs', 'SKILL.md');
    const statePath = path.join(siteDir, '.gutendocs', 'skill-state.json');
    assert.equal(readFileSync(scaffolded, 'utf8'), skill);

    // Without .gutendocs/skill-state.json, a file matching a known prior digest refreshes automatically.
    const priorContent = Buffer.from('# Prior bundled skill snapshot\n', 'utf8');
    const priorDigest = createHash('sha256').update(priorContent).digest('hex');
    rmSync(statePath, { force: true });
    writeFileSync(scaffolded, priorContent);
    assert.equal(
      refreshBundledSkill(siteDir, { knownPriorDigests: new Set([priorDigest]) }),
      'updated',
      'known prior bundled digest must auto-refresh even without skill-state.json',
    );
    assert.equal(readFileSync(scaffolded, 'utf8'), skill);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sha256, currentSha);

    // Default KNOWN_PRIOR_BUNDLED_SKILL_SHA256 refreshes cleanly with no second argument.
    const olderContent = Buffer.from('# Prior tracked snapshot\n', 'utf8');
    const olderDigest = createHash('sha256').update(olderContent).digest('hex');
    writeFileSync(scaffolded, olderContent);
    writeFileSync(statePath, JSON.stringify({ version: 1, sha256: olderDigest }));
    assert.equal(refreshBundledSkill(siteDir), 'updated');
    assert.equal(readFileSync(scaffolded, 'utf8'), skill);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sha256, currentSha);

    // Customized skill is preserved verbatim by both refreshBundledSkill (default) and gutendocs init.
    const customized = `${skill}\nLocal project note.\n`;
    writeFileSync(scaffolded, customized, 'utf8');
    assert.equal(
      refreshBundledSkill(siteDir),
      'preserved',
      'customized skill must not be overwritten',
    );
    let rerunOut = '';
    const again = await runCli(['init'], {
      cwd: siteDir,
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

test('custom block examples in the skill discover, auto-discover assets, override/opt-out, render, and stage cleanly', () => {
  const section = extractSection(skill, '### Custom blocks: blocks/<slug>/');
  const sectionFences = extractFences(section);
  const jsonBlocks = sectionFences.filter((fence) => fence.info === 'json');
  const jsBlocks = sectionFences.filter((fence) => fence.info === 'js');
  const cssBlocks = sectionFences.filter((fence) => fence.info === 'css');
  const markdownBlocks = sectionFences.filter((fence) => fence.info === 'markdown');
  assert.ok(jsonBlocks.length >= 2, 'custom blocks section must include worked and override/opt-out JSON examples');
  assert.ok(jsBlocks.length >= 1, 'custom blocks section must include a copyable editor.js example');
  assert.ok(cssBlocks.length >= 1, 'custom blocks section must include a copyable style.css example');
  assert.ok(markdownBlocks.length >= 1, 'custom blocks section must include a :::hint[...] Markdown directive example');

  const workedManifest = JSON.parse(jsonBlocks[0].body);
  assert.equal(Object.hasOwn(workedManifest, '$schema'), false, 'worked block.json must not require $schema');
  assert.equal(Object.hasOwn(workedManifest, 'editorScript'), false, 'worked block.json must omit editorScript');
  assert.equal(Object.hasOwn(workedManifest, 'style'), false, 'worked block.json must omit style');
  assert.equal(Object.hasOwn(workedManifest, 'viewScript'), false, 'worked block.json must omit viewScript');
  assert.equal(workedManifest.apiVersion, 3);
  assert.equal(workedManifest.name, 'demo/hint');
  assert.deepEqual(workedManifest.attributes?.title, { type: 'string', default: '' });
  assert.equal(workedManifest.gutendocs?.version, 1);
  assert.equal(workedManifest.gutendocs?.directive, 'hint');
  assert.equal(workedManifest.gutendocs?.render?.tag, 'aside');
  assert.deepEqual(workedManifest.gutendocs?.render?.text, { tag: 'strong', attribute: 'title' });

  const editorJs = jsBlocks[0].body;
  assert.doesNotThrow(() => new Function(editorJs), 'worked editor.js must be valid JavaScript');
  assert.match(editorJs, /\bRichText\b/);
  assert.match(editorJs, /\bInnerBlocks\b/);
  assert.match(editorJs, /\buseBlockProps\b/);
  assert.match(editorJs, /save:\s*\(\)\s*=>\s*h\(InnerBlocks\.Content\)/);

  const styleCss = cssBlocks[0].body;
  assert.match(styleCss, /\.wp-block-demo-hint\s*\{/);
  assert.match(styleCss, /\.wp-block-demo-hint\s*>\s*strong\s*\{/);

  const overrideManifest = JSON.parse(jsonBlocks[1].body);
  assert.equal(overrideManifest.editorScript, 'file:./js/edit.js');
  assert.deepEqual(overrideManifest.style, ['file:./css/base.css', 'file:./css/hint.css']);
  assert.deepEqual(overrideManifest.viewScript, []);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-blocks-'));
  try {
    // 1. Minimal block with only block.json + editor.js auto-discovers editorScript and stages cleanly.
    const minimalBlocksRoot = path.join(dir, 'minimal-blocks');
    const hintDir = path.join(minimalBlocksRoot, 'hint');
    mkdirSync(hintDir, { recursive: true });
    writeFileSync(path.join(hintDir, 'block.json'), jsonBlocks[0].body, 'utf8');
    writeFileSync(path.join(hintDir, 'editor.js'), editorJs, 'utf8');

    const minimalRegistry = discoverBlocks({ blocks: minimalBlocksRoot });
    const minimalPlugin = minimalRegistry.blocks.get('demo/hint');
    assert.ok(minimalPlugin, 'worked block example must be discovered');
    assert.equal(minimalPlugin.mappingSource, 'inline');
    assert.equal(minimalPlugin.metadata.editorScript, 'file:./editor.js');
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'style'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'viewScript'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, 'gutendocs'), false);
    assert.equal(Object.hasOwn(minimalPlugin.metadata, '$schema'), false);
    assert.equal(minimalPlugin.renderPlan?.tag, 'aside');
    assert.deepEqual(minimalPlugin.renderPlan?.text, { tag: 'strong', attribute: 'title' });
    assert.ok(minimalRegistry.directives.has('hint'));

    // Verify :::hint[...] directive example parses to demo/hint with title, round-trips byte-for-byte, and renders cleanly.
    const hintSnippet = markdownBlocks[0].body;
    assert.match(hintSnippet, /^:::hint\[.+\]/m, 'custom blocks markdown snippet must use :::hint[Title] shorthand');
    const hintSource = `---\ntitle: Hint Demo\n---\n\n${hintSnippet}`;
    const hintDoc = parseDocument(Buffer.from(hintSource), { path: 'docs/pages/hint-demo.md', ...minimalRegistry });
    assert.equal(serializeDocument(hintDoc).toString(), hintSource, ':::hint[...] snippet must round-trip byte-for-byte');
    const hintNode = hintDoc.tree.children.find((child) => child.name === 'demo/hint');
    assert.ok(hintNode, ':::hint[...] must parse to a demo/hint block node');
    assert.equal(typeof hintNode.attrs.title, 'string');
    assert.ok(hintNode.attrs.title.trim().length > 0, 'demo/hint title attribute must be populated from [Title]');

    const renderWarnings = [];
    const renderedPostContent = buildPostContent(hintDoc, {
      blocks: minimalRegistry.blocks,
      onWarning: (warning) => renderWarnings.push(warning),
    });
    assert.deepEqual(renderWarnings, [], 'worked demo/hint block must render with zero warnings');
    assert.match(
      renderedPostContent,
      new RegExp(`<aside class="wp-block-demo-hint"><strong>${hintNode.attrs.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</strong>`),
    );

    const stagedMinimalDir = path.join(dir, 'staged-minimal');
    const [stagedMinimal] = stageLightweightBlocks(
      [{ slug: 'hint', name: minimalPlugin.name, dirPath: hintDir, metadata: minimalPlugin.metadata }],
      stagedMinimalDir,
    );
    const stagedMinimalJson = JSON.parse(readFileSync(stagedMinimal.manifestPath, 'utf8'));
    assert.equal(stagedMinimalJson.editorScript, 'file:./editor.js');
    assert.equal(Object.hasOwn(stagedMinimalJson, 'gutendocs'), false);
    assert.equal(readFileSync(path.join(hintDir, 'block.json'), 'utf8'), jsonBlocks[0].body);

    // 2. Adding style.css (from the skill) and view.js auto-discovers both without editing block.json.
    writeFileSync(path.join(hintDir, 'style.css'), styleCss, 'utf8');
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
    writeFileSync(path.join(overrideDir, 'js', 'edit.js'), editorJs, 'utf8');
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
});

test('every Markdown and directive example in the skill parses and round-trips', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-examples-'));
  try {
    writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify({ version: 1, title: 'Skill Examples' }), 'utf8');
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

    // Install the worked demo/hint custom block from SKILL.md so :::hint[...] parses and round-trips cleanly.
    const customBlockFences = extractFences(extractSection(skill, '### Custom blocks: blocks/<slug>/'));
    const hintDir = path.join(dir, 'blocks', 'hint');
    mkdirSync(hintDir, { recursive: true });
    writeFileSync(path.join(hintDir, 'block.json'), customBlockFences.find((f) => f.info === 'json').body, 'utf8');
    writeFileSync(path.join(hintDir, 'editor.js'), customBlockFences.find((f) => f.info === 'js').body, 'utf8');
    writeFileSync(path.join(hintDir, 'style.css'), customBlockFences.find((f) => f.info === 'css').body, 'utf8');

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
        assert.match(
          doc.tree.children[0].parts.join(''),
          /<span class="gd-since-inline">[^<]+<\/span>/,
          'inline since block must fold into gd-since-inline inside core/paragraph',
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
      'demo/hint',
    ]) {
      assert.ok(
        parsedBlockNames.has(blockName),
        `parsed skill examples must cover block ${blockName}, saw: ${[...parsedBlockNames].join(', ')}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
