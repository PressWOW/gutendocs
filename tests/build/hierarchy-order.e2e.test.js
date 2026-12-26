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
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { createBufferStream } from './e2e-helpers.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

function resolveBuiltRelPath(distDir, fromOutputRelPath, href) {
  const cleanHref = String(href || '').split(/[?#]/)[0];
  const fromAbsDir = path.dirname(path.join(distDir, ...fromOutputRelPath.split('/')));
  const abs = path.resolve(fromAbsDir, cleanHref);
  const target = abs.endsWith('.html') ? abs : path.join(abs, 'index.html');
  assert.equal(existsSync(target), true, `Expected built target for href="${href}" from ${fromOutputRelPath} at ${target}`);
  return path.relative(distDir, target).split(path.sep).join('/');
}

function collectListItems(ulNode, distDir, fromOutputRelPath, depth = 0, out = []) {
  for (const li of ulNode.childNodes ?? []) {
    if (li.tagName !== 'li') continue;
    const directLink = (li.childNodes ?? []).find((child) => child.tagName === 'a' && hasAttr(child, 'href'));
    const relPath = directLink ? resolveBuiltRelPath(distDir, fromOutputRelPath, getAttr(directLink, 'href')) : null;
    const entry = { relPath, depth, children: [] };
    out.push(entry);
    const nestedUl = (li.childNodes ?? []).find((child) => child.tagName === 'ul');
    if (nestedUl) {
      collectListItems(nestedUl, distDir, fromOutputRelPath, depth + 1, entry.children);
    }
  }
  return out;
}

function flattenListItems(items, out = []) {
  for (const item of items) {
    if (item.relPath) out.push(item.relPath);
    flattenListItems(item.children, out);
  }
  return out;
}

test(
  'static build sidebar and prev-next links agree on hierarchical depth-first pre-order, respect parent: null, and isolate posts',
  { skip: SKIP_LIVE, timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd23-hierarchy-build-'));
    try {
      const pagesDir = path.join(workDir, 'docs', 'pages');
      const guidesFolderDir = path.join(pagesDir, 'guides-folder');
      const postsDir = path.join(workDir, 'docs', 'posts');
      mkdirSync(guidesFolderDir, { recursive: true });
      mkdirSync(postsDir, { recursive: true });

      writeFileSync(
        path.join(workDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, title: 'Hierarchy Order Test' }, null, 2),
        'utf8',
      );
      writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\norder: 0\n---\nHome.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'getting-started.md'), '---\ntitle: Getting Started\norder: 10\nparent: null\n---\nStart.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'installation.md'), '---\ntitle: Installation\norder: 0\nparent: getting-started\n---\nInstall.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'deep-config.md'), '---\ntitle: Deep Config\norder: 0\nparent: installation\n---\nConfig.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'a-step.md'), '---\ntitle: Alpha Step\norder: 5\nparent: getting-started\n---\nAlpha.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'b-step.md'), '---\ntitle: beta step\norder: 5\nparent: getting-started\n---\nBeta.\n', 'utf8');
      writeFileSync(path.join(guidesFolderDir, 'promoted-root.md'), '---\ntitle: Promoted Root\norder: 15\nparent: null\n---\nPromoted.\n', 'utf8');
      writeFileSync(path.join(pagesDir, 'childless.md'), '---\ntitle: Childless Section\norder: 20\nparent: null\n---\nChildless.\n', 'utf8');
      writeFileSync(path.join(guidesFolderDir, 'index.md'), '---\ntitle: Folder Parent\norder: 30\nparent: null\n---\nFolder.\n', 'utf8');
      writeFileSync(path.join(guidesFolderDir, 'inferred-child.md'), '---\ntitle: Inferred Child\norder: 0\n---\nInferred.\n', 'utf8');
      writeFileSync(path.join(postsDir, 'announcement.md'), '---\ntitle: Announcement\norder: 0\n---\nAnnouncement.\n', 'utf8');

      const config = loadConfig(workDir);
      const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
      assert.equal(summary.renderedPages, 11);

      const expectedOrder = [
        'index.html',
        'getting-started/index.html',
        'installation/index.html',
        'deep-config/index.html',
        'a-step/index.html',
        'b-step/index.html',
        'guides-folder/promoted-root/index.html',
        'childless/index.html',
        'guides-folder/index.html',
        'guides-folder/inferred-child/index.html',
      ];

      const distDir = config.paths.output;
      const homeAst = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
      const rootPageList = findElements(
        homeAst,
        (n) => n.tagName === 'ul' && (getAttr(n, 'class') ?? '').split(/\s+/).includes('wp-block-page-list'),
      )[0];
      assert.ok(rootPageList, 'Expected #gd-sidebar .wp-block-page-list on built home page');

      const sidebarTree = collectListItems(rootPageList, distDir, 'index.html');
      assert.deepEqual(flattenListItems(sidebarTree), expectedOrder);

      // Verify exact nesting structure for reparented, deep, root-promoted, and inferred nodes
      const gettingStartedNode = sidebarTree.find((item) => item.relPath === 'getting-started/index.html');
      assert.ok(gettingStartedNode);
      const installationNode = gettingStartedNode.children.find((item) => item.relPath === 'installation/index.html');
      assert.ok(installationNode, 'installation must nest under getting-started');
      assert.ok(
        installationNode.children.some((item) => item.relPath === 'deep-config/index.html'),
        'deep-config must nest under installation',
      );
      assert.equal(
        sidebarTree.some((item) => item.relPath === 'guides-folder/promoted-root/index.html' && item.depth === 0),
        true,
        'parent: null must keep guides-folder/promoted-root at top level',
      );
      const folderParentNode = sidebarTree.find((item) => item.relPath === 'guides-folder/index.html');
      assert.ok(folderParentNode);
      assert.ok(
        folderParentNode.children.some((item) => item.relPath === 'guides-folder/inferred-child/index.html'),
        'inferred-child must nest under guides-folder/index',
      );

      // Every page's prev-next slot matches the exact depth-first pre-order and excludes posts
      for (let i = 0; i < expectedOrder.length; i += 1) {
        const relPage = expectedOrder[i];
        const ast = parse5.parse(readFileSync(path.join(distDir, ...relPage.split('/')), 'utf8'));
        const prevNextNav = findElements(
          ast,
          (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next',
        )[0];
        assert.ok(prevNextNav, `${relPage}: missing <nav data-gutendocs="prev-next">`);
        assert.equal(hasAttr(prevNextNav, 'hidden'), false, `${relPage}: prev-next must be visible`);
        assert.equal(hasAttr(prevNextNav, 'data-pagefind-ignore'), true, `${relPage}: prev-next must be ignored by Pagefind`);

        const prevLink = findElements(prevNextNav, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev')[0];
        const nextLink = findElements(prevNextNav, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next')[0];

        if (i === 0) {
          assert.equal(prevLink, undefined, `${relPage}: first page must not have rel="prev"`);
        } else {
          assert.ok(prevLink, `${relPage}: expected rel="prev"`);
          assert.equal(resolveBuiltRelPath(distDir, relPage, getAttr(prevLink, 'href')), expectedOrder[i - 1]);
        }

        if (i === expectedOrder.length - 1) {
          assert.equal(nextLink, undefined, `${relPage}: last page must not have rel="next"`);
        } else {
          assert.ok(nextLink, `${relPage}: expected rel="next"`);
          assert.equal(resolveBuiltRelPath(distDir, relPage, getAttr(nextLink, 'href')), expectedOrder[i + 1]);
        }
      }

      // Single post is isolated from pages sidebar and prev-next links
      const postPath = path.join(distDir, 'posts', 'announcement', 'index.html');
      assert.equal(existsSync(postPath), true);
      const postAst = parse5.parse(readFileSync(postPath, 'utf8'));
      assert.equal(findElements(postAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next').length, 0);
      assert.equal(flattenListItems(sidebarTree).includes('posts/announcement/index.html'), false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
