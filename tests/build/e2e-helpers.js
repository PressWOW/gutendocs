import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function listFilesRecursive(dir, prefix = '', acc = []) {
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

export function createBufferStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    toString() {
      return out;
    },
  };
}

export function createAnimatedGifBuffer() {
  return Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x21, 0xff, 0x0b,
    0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
    0x03, 0x01, 0x00, 0x00, 0x00,
    0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b,
  ]);
}

export async function queryBuiltPagefindMany(distDir, queries, { mountPrefix = '/sub/docs/' } = {}) {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(new RegExp(`^${mountPrefix}`), '');
    const full = path.join(distDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}${mountPrefix}`;

  const prevLocation = globalThis.location;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = {
      currentScript: null,
      querySelector: () => ({ getAttribute: () => 'en' }),
    };
    globalThis.fetch = (u, opts) => origFetch(new URL(u, base).href, opts);

    const pfClient = await import(
      `${path.join(distDir, 'pagefind', 'pagefind.js')}?q=${Date.now()}-${Math.random()}`
    );
    await pfClient.options({ basePath: `${mountPrefix}pagefind/`, baseUrl: mountPrefix });
    await pfClient.init();
    const resultsByQuery = new Map();
    for (const query of queries) {
      const res = await pfClient.search(query);
      const items = await Promise.all(res.results.map((r) => r.data()));
      resultsByQuery.set(query, items);
    }
    await pfClient.destroy?.();
    return { resultsByQuery, base };
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = prevLocation;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function queryBuiltPagefind(distDir, query, { mountPrefix = '/sub/docs/' } = {}) {
  const { resultsByQuery, base } = await queryBuiltPagefindMany(distDir, [query], { mountPrefix });
  return { items: resultsByQuery.get(query) ?? [], base };
}

export async function createRichBuildProject(workDir) {
  const projectDir = path.join(workDir, 'project');
  mkdirSync(path.join(projectDir, 'docs', 'pages', 'section'), { recursive: true });
  mkdirSync(path.join(projectDir, 'docs', 'posts'), { recursive: true });
  mkdirSync(path.join(projectDir, 'docs', 'guides'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'gutendocs.json'),
    JSON.stringify(
      {
        version: 1,
        title: 'Rich Build Docs',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
        deploy: {
          default: { plugin: 'folder', options: { path: '../out-deploy' } },
        },
      },
      null,
      2,
    ),
  );

  // Create large raster (1800x1000), small raster (300x200), SVG, and animated GIF under docs/
  const largePngPath = path.join(projectDir, 'docs', 'pages', 'hero.png');
  const smallPngPath = path.join(projectDir, 'docs', 'pages', 'thumb.png');
  const svgPath = path.join(projectDir, 'docs', 'pages', 'icon.svg');
  const gifPath = path.join(projectDir, 'docs', 'pages', 'anim.gif');

  await sharp({
    create: { width: 1800, height: 1000, channels: 3, background: { r: 25, g: 90, b: 180 } },
  })
    .png()
    .toFile(largePngPath);

  await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 180, g: 60, b: 40 } },
  })
    .png()
    .toFile(smallPngPath);

  writeFileSync(
    svgPath,
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20"/></svg>',
  );
  writeFileSync(gifPath, createAnimatedGifBuffer());

  const origHashes = {
    large: sha256File(largePngPath),
    small: sha256File(smallPngPath),
    svg: sha256File(svgPath),
    gif: sha256File(gifPath),
  };

  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Overview',
      'order: 1',
      '---',
      '',
      'Unique home phrase: aurora-photon-9000.',
      '',
      ':::note[Requirements]',
      'Callout searchable token: nebula-callout-77.',
      ':::',
      '',
      '::::tabs',
      ':::tab {"label":"npm","key":"pkg"}',
      '```ts title="setup.ts"',
      'export const ready = true;',
      '```',
      ':::',
      ':::tab {"label":"pnpm","key":"pkg"}',
      'Run `pnpm install`.',
      ':::',
      '::::',
      '',
      '::::cards',
      ':::card {"title":"Child Card","href":"section/child.md"}',
      'Jump to the promoted child page.',
      ':::',
      '::::',
      '',
      '![Hero](hero.png)',
      '',
      '![Thumb](thumb.png)',
      '',
      '![Icon](icon.svg)',
      '',
      '![Animation](anim.gif)',
      '',
      '[External Link](https://example.org/handbook)',
      '',
      '[Promoted Child](section/child.md)',
    ].join('\n'),
  );

  // Hidden draft parent + published child explicitly referencing that draft parent
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'section', 'index.md'),
    '---\ntitle: Draft Section Parent\nstatus: draft\norder: 2\n---\n\nSecret draft parent content.\n',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'section', 'child.md'),
    '---\ntitle: Published Child\nparent: section/index\norder: 3\n---\n\n## Setup\n\nChild content.\n\n## Setup\n\nDuplicate heading.\n',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'posts', 'changelog.md'),
    '---\ntitle: Changelog\n---\n\nInitial launch notes.\n',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'guides', 'quickstart.md'),
    '---\ntitle: Quickstart\n---\n\nStep one guide.\n',
  );

  return { projectDir, origHashes, largePngPath, smallPngPath, svgPath, gifPath };
}
