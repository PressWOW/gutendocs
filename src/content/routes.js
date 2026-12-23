import { fail, normalizeSlug, normalizeStem, validateMetadata } from './metadata.js';
import { matchReservedPath } from './registry.js';

/** Map a file under docsRoot to its immutable source identity and public route. */
export function documentIdentity(
  path,
  { docsRoot = 'docs', postTypes = {}, reserved = ['assets', 'pagefind'] } = {},
) {
  const prefix = docsRoot.replace(/\/$/, '') + '/';
  if (!path.startsWith(prefix) || !path.endsWith('.md'))
    fail(path, 1, `Expected ${prefix}<folder>/<stem>.md`);
  const [folder, ...parts] = path.slice(prefix.length, -3).split('/');
  normalizeSlug(folder, path);
  const type = folder === 'pages' ? 'page' : folder === 'posts' ? 'post' : postTypes[folder]?.type;
  if (!type) fail(path, 1, `Unknown type folder ${folder}`);
  const stem = normalizeStem(parts.join('/'), path);
  if (parts.at(-1) === 'index') parts.pop();
  if (folder !== 'pages') parts.unshift(folder);
  const routeRel = parts.join('/');
  if (matchReservedPath(routeRel, reserved)) fail(path, 1, 'Reserved asset route');
  return { path, folder, type, stem, route: '/' + parts.map((part) => part + '/').join('') };
}

/** Validate the whole snapshot and return copies with resolved parent stems. */
export function validateTree(documents, options) {
  const routes = new Map(),
    byStem = new Map();
  const entries = documents.map(({ path, metadata, lines, locations }) => {
    const item = {
      ...documentIdentity(path, options),
      metadata: validateMetadata(metadata, path, locations ?? lines),
      lines,
    };
    const conflict = routes.get(item.route);
    if (conflict) fail(path, 1, `Duplicate route ${item.route} also owned by ${conflict}`);
    routes.set(item.route, path);
    const key = item.type + '/' + item.stem;
    if (byStem.has(key)) fail(path, 1, `Ambiguous stem also owned by ${byStem.get(key).path}`);
    byStem.set(key, item);
    return item;
  });
  for (const item of entries) {
    const { path, metadata, type, stem } = item;
    const find = (parent) => byStem.get(type + '/' + parent);
    item.parent = metadata.parent ?? null;
    if (metadata.parent === undefined) {
      const parts = stem.split('/');
      while (parts.pop()) {
        const candidate = [...parts, 'index'].join('/');
        if (candidate !== stem && find(candidate)) {
          item.parent = candidate;
          break;
        }
      }
    }
    if (item.parent !== null && !find(item.parent))
      fail(path, item.lines?.parent ?? 2, `Missing parent ${item.parent}`);
  }
  const done = new Set();
  for (const entry of entries) {
    const chain = new Set();
    let item = entry;
    while (item && !done.has(item)) {
      if (chain.has(item)) fail(item.path, item.lines?.parent ?? 2, `Parent cycle through ${item.stem}`);
      chain.add(item);
      item = item.parent === null ? null : byStem.get(item.type + '/' + item.parent);
    }
    for (const visited of chain) done.add(visited);
  }
  return entries;
}
