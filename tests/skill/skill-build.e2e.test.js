import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'gutendocs');

function listFilesRecursive(dir, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, rel, acc);
    else if (entry.isFile()) acc.push(rel);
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
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function extractFences(markdown, label) {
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

test(
  'all runnable examples across SKILL.md and references/*.md check and build end-to-end with the real gutendocs CLI',
  { timeout: 180_000 },
  async (t) => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-skill-build-'));
    const dir = path.join(workDir, 'project');
    mkdirSync(dir, { recursive: true });
    try {
      const skillDocs = listFilesRecursive(SKILL_DIR)
        .filter((rel) => rel.endsWith('.md'))
        .map((rel) => ({ rel, text: readFileSync(path.join(SKILL_DIR, ...rel.split('/')), 'utf8') }));

      let projectTitle = 'Skill Examples';
      const markdownBlocks = [];

      for (const doc of skillDocs) {
        const fences = extractFences(doc.text, doc.rel);
        const phpFence = fences.find((f) => f.info === 'php');
        const jsFence = fences.find((f) => f.info === 'js');
        const cssFence = fences.find((f) => f.info === 'css');

        for (const block of fences.filter((f) => f.info === 'json')) {
          const parsed = JSON.parse(block.body);
          if (parsed.apiVersion && typeof parsed.name === 'string') {
            const slug = parsed.gutendocs?.directive || parsed.name.split('/')[1];
            const blockDir = path.join(dir, 'blocks', slug);
            mkdirSync(blockDir, { recursive: true });
            writeFileSync(path.join(blockDir, 'block.json'), block.body, 'utf8');
            if (phpFence) writeFileSync(path.join(blockDir, 'render.php'), phpFence.body, 'utf8');
            if (jsFence) writeFileSync(path.join(blockDir, 'editor.js'), jsFence.body, 'utf8');
            if (cssFence) writeFileSync(path.join(blockDir, 'style.css'), cssFence.body, 'utf8');
          } else if (parsed.version === 1 && typeof parsed.siteTitle === 'string' && projectTitle === 'Skill Examples') {
            projectTitle = parsed.siteTitle;
          }
        }

        for (const md of fences.filter((f) => f.info === 'markdown')) {
          markdownBlocks.push(md);
        }
      }

      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify({ version: 1, siteTitle: projectTitle }, null, 2),
        'utf8',
      );
      const pagesDir = path.join(dir, 'docs', 'pages');
      mkdirSync(pagesDir, { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

      writeFileSync(path.join(pagesDir, 'install.md'), '---\ntitle: Install\n---\n\nInstall Gutendocs.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'configure.md'), '---\ntitle: Configure\n---\n\nConfigure Gutendocs.\n', 'utf8');

      const [samplePng, sampleJpg] = await Promise.all([
        sharp({ create: { width: 320, height: 180, channels: 4, background: { r: 24, g: 72, b: 144, alpha: 1 } } }).png().toBuffer(),
        sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 30, g: 64, b: 96 } } }).jpeg().toBuffer(),
      ]);
      for (const [name, data] of [
        ['diagram.png', samplePng],
        ['first.png', samplePng],
        ['second.png', samplePng],
        ['banner.jpg', sampleJpg],
        ['walkthrough.mp3', Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00')],
        ['demo.mp4', Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom')],
        ['sample.pdf', Buffer.from('%PDF-1.4\n%%EOF\n')],
      ]) {
        writeFileSync(path.join(pagesDir, name), data);
      }

      // Combine body-only examples into index.md so one Playground worker renders every example quickly.
      const bodyParts = [];
      const expectedRoutes = ['index.html', 'install/index.html', 'configure/index.html'];
      for (const [index, fragment] of markdownBlocks.entries()) {
        if (fragment.body.startsWith('---\n')) {
          writeFileSync(path.join(pagesDir, `example-${index}.md`), fragment.body, 'utf8');
          expectedRoutes.push(`example-${index}/index.html`);
        } else {
          bodyParts.push(fragment.body.trimEnd());
        }
      }
      writeFileSync(path.join(pagesDir, 'index.md'), `---\ntitle: Home\n---\n\n${bodyParts.join('\n\n')}\n`, 'utf8');

      // Offline gutendocs check passes with zero errors
      let checkOut = '';
      let checkErr = '';
      const checkCode = await runCli(['check'], {
        cwd: dir,
        stdout: { write(c) { checkOut += String(c); } },
        stderr: { write(c) { checkErr += String(c); } },
      });
      assert.equal(checkCode, 0, `gutendocs check failed:\n${checkOut}\n${checkErr}`);
      assert.match(checkOut, /0 errors/);

      // Full gutendocs build via real CLI subprocess succeeds cleanly
      const result = await runCliProcess(['build'], dir, { signal: t.signal });
      assert.equal(result.code, 0, `gutendocs build failed:\n${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stderr, /\b(?:warn|warning|error)\b|\x1b/i, `unexpected stderr:\n${result.stderr}`);
      assert.match(result.stderr, /^==> Building /);
      assert.match(
        result.stdout,
        new RegExp(`Built ${expectedRoutes.length} pages, \\d+ assets?, indexed ${expectedRoutes.length} pages -> dist/`),
      );

      const distDir = path.join(dir, 'dist');
      const htmlByRoute = new Map();
      for (const routeHtml of expectedRoutes) {
        const full = path.join(distDir, ...routeHtml.split('/'));
        assert.ok(existsSync(full), `expected rendered route ${routeHtml}`);
        const html = readFileSync(full, 'utf8');
        assert.doesNotMatch(html, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);
        const ast = parse5.parse(html);
        assert.equal(findElements(ast, (node) => node.tagName === 'h1').length, 1, `${routeHtml} must have one <h1>`);
        htmlByRoute.set(routeHtml, { html, ast });
      }

      const combinedHtml = [...htmlByRoute.values()].map((v) => v.html).join('\n');
      const combinedAst = parse5.parse(combinedHtml);

      // When inline since, :comment, or :tooltip examples are present, verify their rendered static-build behavior.
      if (markdownBlocks.some((f) => f.body.includes('<!-- wp:paragraph -->') && f.body.includes('wp:gutendocs/since'))) {
        const inlineSinceParagraphs = findElements(
          combinedAst,
          (node) =>
            node.tagName === 'p' &&
            findElements(
              node,
              (child) => child.tagName === 'span' && (getAttr(child, 'class') || '').split(/\s+/).includes('gd-since-inline'),
            ).length > 0,
        );
        assert.ok(inlineSinceParagraphs.length >= 1, 'inline since must render <span class="gd-since-inline"> inside <p>');
      }

      for (const f of markdownBlocks) {
        for (const [, commentNote] of f.body.matchAll(/(?<!\\):comment\[([^\]]+)\]/g)) {
          assert.equal(combinedHtml.includes(commentNote), false, 'built HTML must strip internal comment note');
        }
      }
      if (markdownBlocks.some((f) => f.body.includes(':comment['))) {
        assert.doesNotMatch(combinedHtml, /:comment\[|data-gd-comment=/);
      }
      if (markdownBlocks.some((f) => f.body.includes(':tooltip['))) {
        assert.doesNotMatch(combinedHtml, /:tooltip\[/);
        assert.match(combinedHtml, /gd-tooltip/);
      }

      const emittedFiles = listFilesRecursive(distDir);
      assert.ok(emittedFiles.includes('pagefind/pagefind.js'));
      assert.equal(emittedFiles.some((f) => f.endsWith('.md')), false);
      assert.equal(emittedFiles.some((f) => /(?:^|\/)llms(?:-full)?\.txt$/i.test(f)), false);
      assert.equal(emittedFiles.some((f) => f.includes('.gutendocs')), false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
