import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr, getTextContent } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import {
  assertPrevNextChain,
  createBufferStream,
  flattenTree,
  parsePageListTree,
} from './e2e-helpers.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

test(
  'static build sidebar and prev-next links follow folder hierarchy, <dir>.md sibling fallback, synthesized placeholders, draft-only pruning, and post isolation',
  { skip: SKIP_LIVE, timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd23-hierarchy-build-'));
    try {
      const pagesDir = path.join(workDir, 'docs', 'pages');
      const installDir = path.join(pagesDir, 'getting-started', 'installation');
      const guidesDir = path.join(pagesDir, 'guides');
      const autoSectionDir = path.join(pagesDir, 'auto-section');
      const draftOnlyDir = path.join(pagesDir, 'draft-only');
      const postsDir = path.join(workDir, 'docs', 'posts');
      mkdirSync(installDir, { recursive: true });
      mkdirSync(guidesDir, { recursive: true });
      mkdirSync(autoSectionDir, { recursive: true });
      mkdirSync(draftOnlyDir, { recursive: true });
      mkdirSync(postsDir, { recursive: true });

      writeFileSync(
        path.join(workDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, siteTitle: 'Hierarchy Order Test' }, null, 2),
        'utf8',
      );
      writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\norder: 0\n---\nHome.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'getting-started', 'index.md'), '---\ntitle: Getting Started\norder: 10\n---\nStart.\n', 'utf8');
      writeFileSync(path.join(installDir, 'index.md'), '---\ntitle: Installation\norder: 0\n---\nInstall.\n', 'utf8');
      writeFileSync(path.join(installDir, 'deep-config.md'), '---\ntitle: Deep Config\norder: 0\n---\nConfig.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'getting-started', 'a-step.md'), '---\ntitle: Alpha Step\nnavTitle: Zulu Step\norder: 5\n---\nAlpha.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'getting-started', 'b-step.md'), '---\ntitle: beta step\norder: 5\n---\nBeta.\n', 'utf8');
      // <dir>.md sibling fallback (guides.md parents guides/child.md when guides/index.md is absent)
      writeFileSync(path.join(pagesDir, 'guides.md'), '---\ntitle: Guides\norder: 20\n---\nGuides overview.\n', 'utf8');
      writeFileSync(path.join(guidesDir, 'child.md'), '---\ntitle: Guides Child\norder: 0\n---\nGuides child body.\n', 'utf8');
      // Missing-index folder synthesizes empty auto-section/index.md placeholder (order: 0, title: "Auto Section")
      writeFileSync(path.join(autoSectionDir, 'leaf.md'), '---\ntitle: Auto Leaf\norder: 0\n---\nLeaf body.\n', 'utf8');
      // Draft-only folder's synthesized placeholder must be pruned in published builds
      writeFileSync(path.join(draftOnlyDir, 'secret.md'), '---\ntitle: Secret Draft\nstatus: draft\norder: 0\n---\nDraft.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'childless.md'), '---\ntitle: Childless Section\norder: 30\n---\nChildless.\n', 'utf8');
      writeFileSync(path.join(postsDir, 'announcement.md'), '---\ntitle: Announcement\norder: 0\n---\nAnnouncement.\n', 'utf8');

      const config = loadConfig(workDir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assert.equal(summary.renderedPages, 12);

      const expectedOrder = [
        'auto-section/index.html',
        'auto-section/leaf/index.html',
        'index.html',
        'getting-started/index.html',
        'getting-started/installation/index.html',
        'getting-started/installation/deep-config/index.html',
        'getting-started/a-step/index.html',
        'getting-started/b-step/index.html',
        'guides/index.html',
        'guides/child/index.html',
        'childless/index.html',
      ];

      const distDir = config.paths.output;
      // Draft-only folder and its synthesized placeholder must be pruned completely
      assert.equal(existsSync(path.join(distDir, 'draft-only', 'index.html')), false, 'draft-only synthetic placeholder must be pruned');
      assert.equal(existsSync(path.join(distDir, 'draft-only', 'secret', 'index.html')), false, 'draft leaf must be excluded');

      // Synthesized placeholder page renders valid HTML with its derived title
      const placeholderHtml = readFileSync(path.join(distDir, 'auto-section', 'index.html'), 'utf8');
      assert.match(placeholderHtml, /<h1[^>]*>Auto Section<\/h1>/);

      const sidebarTree = parsePageListTree(readFileSync(path.join(distDir, 'index.html'), 'utf8'), {
        distDir,
        fromOutputRelPath: 'index.html',
      });
      const sidebarRelPaths = flattenTree(sidebarTree, (item) => item.relPath).filter(Boolean);
      assert.deepEqual(sidebarRelPaths, expectedOrder);
      // GD-79: navTitle changes menu & prev-next labels without changing sibling sort order or <h1>
      const labelByRel = new Map(flattenTree(sidebarTree).map((item) => [item.relPath, item.label]));
      assert.equal(labelByRel.get('getting-started/a-step/index.html'), 'Zulu Step');
      assert.equal(labelByRel.get('getting-started/b-step/index.html'), 'beta step');
      const aStepHtml = readFileSync(path.join(distDir, 'getting-started', 'a-step', 'index.html'), 'utf8');
      assert.match(aStepHtml, /<h1[^>]*>Alpha Step<\/h1>/);
      const bStepAst = parse5.parse(readFileSync(path.join(distDir, 'getting-started', 'b-step', 'index.html'), 'utf8'));
      const bPrev = findElements(bStepAst, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev')[0];
      assert.equal(getTextContent(bPrev).trim(), 'Zulu Step');

      // Verify exact nesting for nested folders, <dir>.md fallback, and synthesized placeholder
      const autoSectionNode = sidebarTree.find((item) => item.relPath === 'auto-section/index.html');
      assert.ok(autoSectionNode, 'synthesized auto-section placeholder must appear in sidebar');
      assert.ok(
        autoSectionNode.children.some((item) => item.relPath === 'auto-section/leaf/index.html'),
        'auto-section/leaf must nest under synthesized auto-section/index',
      );
      const gettingStartedNode = sidebarTree.find((item) => item.relPath === 'getting-started/index.html');
      assert.ok(gettingStartedNode);
      const installationNode = gettingStartedNode.children.find(
        (item) => item.relPath === 'getting-started/installation/index.html',
      );
      assert.ok(installationNode, 'getting-started/installation must nest under getting-started');
      assert.ok(
        installationNode.children.some((item) => item.relPath === 'getting-started/installation/deep-config/index.html'),
        'deep-config must nest under getting-started/installation',
      );
      const guidesNode = sidebarTree.find((item) => item.relPath === 'guides/index.html');
      assert.ok(guidesNode, 'guides.md sibling fallback must appear at root level');
      assert.ok(
        guidesNode.children.some((item) => item.relPath === 'guides/child/index.html'),
        'guides/child must nest under guides.md sibling fallback',
      );

      // Every page's prev-next slot matches the exact depth-first pre-order and excludes posts
      assertPrevNextChain(distDir, expectedOrder, { checkPagefindIgnore: true });

      // Single post is isolated from pages sidebar and prev-next links
      const postPath = path.join(distDir, 'posts', 'announcement', 'index.html');
      assert.equal(existsSync(postPath), true);
      const postAst = parse5.parse(readFileSync(postPath, 'utf8'));
      assert.equal(findElements(postAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next').length, 0);
      assert.equal(sidebarRelPaths.includes('posts/announcement/index.html'), false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
