import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import {
  findElements,
  getAttr,
  GUTENDOCS_SLOTS,
  REPO_ROOT,
  THEME_DIR,
} from './fixture.js';

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((err) => (err ? reject(err) : resolve(address.port)));
    });
    server.on('error', reject);
  });
}

test(
  'live WordPress Playground activates zero-PHP theme and renders valid CSS variables, flex chrome, single skip link, and all templates',
  { timeout: 120_000 },
  async () => {
    const cliBin = path.join(REPO_ROOT, 'node_modules/.bin/wp-playground-cli');
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gd-theme-pg-'));
    const blueprintPath = path.join(tmpDir, 'blueprint.json');
    const port = await getFreePort();

    writeFileSync(
      blueprintPath,
      JSON.stringify({
        steps: [
          { step: 'activateTheme', themeFolderName: 'gutendocs' },
          {
            step: 'runPHP',
            code: `<?php
              require "/wordpress/wp-load.php";
              $theme = wp_get_theme();
              update_option("show_on_front", "page");
              update_option("page_on_front", 2);
              file_put_contents("/wordpress/theme-check.json", json_encode([
                "name" => $theme->get("Name"),
                "version" => $theme->get("Version"),
                "is_block_theme" => $theme->is_block_theme(),
                "stylesheet" => $theme->get_stylesheet(),
                "errors" => $theme->errors() ? $theme->errors()->get_error_messages() : [],
              ]));
            `,
          },
        ],
      }),
    );

    const child = spawn(
      cliBin,
      [
        'server',
        `--port=${port}`,
        `--mount=${THEME_DIR}:/wordpress/wp-content/themes/gutendocs`,
        `--blueprint=${blueprintPath}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    try {
      const deadline = Date.now() + 90_000;
      let themeInfo = null;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`wp-playground-cli exited early (${child.exitCode}): ${stderr}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${port}/theme-check.json`);
          if (res.status === 200) {
            themeInfo = await res.json();
            break;
          }
        } catch {
          // Server still starting
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      assert.ok(themeInfo, `WordPress Playground did not become ready: ${stderr}`);
      assert.equal(themeInfo.name, 'Gutendocs');
      assert.equal(themeInfo.is_block_theme, true);
      assert.deepEqual(themeInfo.errors, []);

      const routes = [
        { name: 'front-page', urlPath: '/', status: 200, slots: GUTENDOCS_SLOTS },
        { name: 'page', urlPath: '/?page_id=2', status: 200, slots: GUTENDOCS_SLOTS },
        { name: 'single', urlPath: '/?p=1', status: 200, slots: GUTENDOCS_SLOTS },
        { name: 'archive', urlPath: '/?cat=1', status: 200, slots: ['search', 'sidebar'] },
        { name: '404', urlPath: '/?p=999999', status: 404, slots: ['search', 'sidebar'] },
      ];

      for (const route of routes) {
        const res = await fetch(`http://127.0.0.1:${port}${route.urlPath}`);
        assert.equal(res.status, route.status, `${route.name}: HTTP status`);
        const html = await res.text();
        assert.doesNotMatch(
          html,
          /(Fatal error|Warning:|Notice:|Deprecated:)/i,
          `${route.name}: unexpected PHP diagnostic`,
        );

        const doc = parse5.parse(html);

        // Single WordPress native skip link targeting #gd-main-content
        const skipLinks = findElements(
          doc,
          (n) => n.tagName === 'a' && (getAttr(n, 'class') ?? '').includes('skip-link'),
        );
        assert.equal(skipLinks.length, 1, `${route.name}: expected exactly one skip link`);
        assert.equal(getAttr(skipLinks[0], 'href'), '#gd-main-content');

        // Semantic landmarks + single H1
        assert.equal(findElements(doc, (n) => n.tagName === 'header').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'main').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'footer').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'h1').length, 1, `${route.name}: single <h1>`);

        // Flex header/footer classes rendered by WordPress
        for (const cls of ['gd-header-inner', 'gd-header-brand', 'gd-footer-inner']) {
          const el = findElements(doc, (n) => (getAttr(n, 'class') ?? '').includes(cls))[0];
          assert.ok(el, `${route.name}: missing .${cls}`);
          assert.match(getAttr(el, 'class') ?? '', /\bis-layout-flex\b/, `${route.name}: .${cls} must be is-layout-flex`);
        }

        // Expected data-gutendocs slots present in DOM
        for (const slot of route.slots) {
          assert.equal(
            findElements(doc, (n) => getAttr(n, 'data-gutendocs') === slot).length,
            1,
            `${route.name}: missing [data-gutendocs="${slot}"]`,
          );
        }

        // On front-page, verify every var(--wp--preset--*) and var(--wp--custom--*) used in Global Styles is defined by WordPress!
        if (route.name === 'front-page') {
          const globalStyleEl = findElements(
            doc,
            (n) => n.tagName === 'style' && getAttr(n, 'id') === 'global-styles-inline-css',
          )[0];
          assert.ok(globalStyleEl, 'WordPress must emit global-styles-inline-css');
          const globalCss = globalStyleEl.childNodes.map((c) => c.value ?? '').join('');
          const definedInLiveWp = new Set(
            [...globalCss.matchAll(/(--wp--(?:preset|custom)--[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
          );
          const usedInLiveWp = new Set(
            [...globalCss.matchAll(/var\((--wp--(?:preset|custom)--[a-z0-9-]+)\)/g)].map((m) => m[1]),
          );
          assert.ok(usedInLiveWp.size > 0);
          for (const cssVar of usedInLiveWp) {
            assert.ok(
              definedInLiveWp.has(cssVar),
              `Live WordPress global-styles-inline-css references undefined variable ${cssVar}`,
            );
          }
        }
      }
    } finally {
      child.kill('SIGTERM');
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
