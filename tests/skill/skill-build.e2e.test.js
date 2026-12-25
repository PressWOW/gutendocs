import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';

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

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

function collectPageCss(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  const inlineStyles = findElements(htmlAst, (n) => n.tagName === 'style').map(textOf).join('\n');
  const linkedCss = findElements(
    htmlAst,
    (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
  )
    .map((n) => getAttr(n, 'href'))
    .filter((href) => href && !/^https?:/i.test(href))
    .map((href) => {
      const target = path.resolve(pageDir, href);
      return existsSync(target) ? readFileSync(target, 'utf8') : '';
    })
    .join('\n');
  return `${inlineStyles}\n${linkedCss}`;
}

const fences = extractFences(skill);

test(
  'skill runnable examples build end-to-end with the real gutendocs build CLI',
  { timeout: 180_000 },
  async (t) => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-build-'));
    const dir = path.join(workDir, 'project');
    mkdirSync(dir, { recursive: true });
    try {
      const configJsonBlocks = extractFences(extractSection(skill, '## Configuration: gutendocs.json')).filter(
        (fence) => fence.info === 'json',
      );
      assert.ok(
        configJsonBlocks.length >= 2,
        'SKILL.md Configuration section must include minimal and full gutendocs.json examples',
      );
      const markdownBlocks = fences.filter((fence) => fence.info === 'markdown');
      const fullDocs = markdownBlocks.filter((fence) => fence.body.startsWith('---\n'));
      const fragments = markdownBlocks.filter((fence) => !fence.body.startsWith('---\n'));

      // Use the minimal gutendocs.json example directly from SKILL.md.
      writeFileSync(path.join(dir, 'gutendocs.json'), configJsonBlocks[0].body, 'utf8');
      mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

      // Install the worked demo/hint custom block directly from SKILL.md under blocks/hint/.
      const customBlockFences = extractFences(extractSection(skill, '### Custom blocks: blocks/<slug>/'));
      const hintBlockJson = customBlockFences.find((fence) => fence.info === 'json');
      const hintEditorJs = customBlockFences.find((fence) => fence.info === 'js');
      const hintStyleCss = customBlockFences.find((fence) => fence.info === 'css');
      assert.ok(hintBlockJson && hintEditorJs && hintStyleCss, 'SKILL.md Custom blocks section must include block.json, editor.js, and style.css');
      const hintBlockDir = path.join(dir, 'blocks', 'hint');
      mkdirSync(hintBlockDir, { recursive: true });
      writeFileSync(path.join(hintBlockDir, 'block.json'), hintBlockJson.body, 'utf8');
      writeFileSync(path.join(hintBlockDir, 'editor.js'), hintEditorJs.body, 'utf8');
      writeFileSync(path.join(hintBlockDir, 'style.css'), hintStyleCss.body, 'utf8');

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

      const hintFragment = renderedFragments.find((entry) => entry.body.includes(':::hint['));
      assert.ok(hintFragment, 'skill must include the :::hint[...] directive example');
      const hintAst = parse5.parse(hintFragment.html);
      const hintAsides = findElements(
        hintAst,
        (node) => node.tagName === 'aside' && (getAttr(node, 'class') || '').split(/\s+/).includes('wp-block-demo-hint'),
      );
      assert.equal(hintAsides.length, 1, ':::hint[...] page must render one <aside class="wp-block-demo-hint">');
      const hintStrongs = findElements(hintAsides[0], (node) => node.tagName === 'strong');
      assert.equal(hintStrongs.length, 1, 'demo/hint must render a single <strong> title element');
      assert.equal(textOf(hintStrongs[0]).trim(), 'Keep media nearby');
      const hintParagraphs = findElements(hintAsides[0], (node) => node.tagName === 'p');
      assert.equal(hintParagraphs.length, 1, 'demo/hint must render inner child paragraph content');
      assert.match(textOf(hintParagraphs[0]), /Store images next to the page/);

      const hintPageCss = collectPageCss(distDir, hintFragment.htmlRel, hintAst);
      assert.match(hintPageCss, /\.wp-block-demo-hint\s*\{/, 'demo/hint CSS rule must be emitted and active on rendered page');
      assert.match(
        hintPageCss,
        /\.wp-block-demo-hint\s*>\s*strong\s*\{/,
        'demo/hint title CSS rule must be emitted and active on rendered page',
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
        'wp-block-demo-hint',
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
      const fullConfigExample = JSON.parse(configJsonBlocks.at(-1).body);
      assert.ok(fullConfigExample.deploy, 'full gutendocs.json example must define deploy');
      const minimalWithDeploy = {
        ...JSON.parse(configJsonBlocks[0].body),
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
