import { parentDirOfStem } from './ids.js';
import { fail, normalizeSlug, normalizeStem, validateMetadata } from './metadata.js';
import { computePermalinkRoute } from './patterns.js';
import { matchReservedPath } from './registry.js';

/** Map a file under docsRoot to its immutable source identity and public route. */
export function documentIdentity(
  path,
  { docsRoot = 'docs', postTypes = {}, reserved = ['assets', 'pagefind'], date = null } = {},
) {
  const prefix = docsRoot.replace(/\/$/, '') + '/';
  if (!path.startsWith(prefix) || !path.endsWith('.md'))
    fail(path, 1, `Expected ${prefix}<folder>/<stem>.md`);
  const [folder, ...parts] = path.slice(prefix.length, -3).split('/');
  normalizeSlug(folder, path);
  const typeDef = postTypes[folder];
  const type = folder === 'pages' ? 'page' : folder === 'posts' ? 'post' : typeDef?.type;
  if (!type) fail(path, 1, `Unknown type folder ${folder}`);
  const stem = normalizeStem(parts.join('/'), path);
  const routeRes = computePermalinkRoute({
    folder,
    wpType: type,
    stem,
    permalink: typeDef?.permalink ?? null,
    date,
  });
  if (!routeRes.ok) fail(path, 1, routeRes.message);
  if (matchReservedPath(routeRes.route, reserved)) fail(path, 1, 'Reserved asset route');
  const hierarchical = folder === 'pages' ? true : folder === 'posts' ? false : Boolean(typeDef?.hierarchical);
  return { path, folder, type, hierarchical, stem, route: routeRes.route };
}

/** Validate the whole snapshot and return copies with folder-derived parent stems. */
export function validateTree(documents, options) {
  const routes = new Map(),
    byStem = new Map();
  const entries = documents.map(({ path, metadata, lines, locations }) => {
    const validatedMeta = validateMetadata(metadata, path, locations ?? lines);
    const item = {
      ...documentIdentity(path, { ...options, date: validatedMeta.date ?? null }),
      metadata: validatedMeta,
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
    item.parent = null;
    if (!item.hierarchical) continue;
    const dirPrefix = parentDirOfStem(item.stem);
    if (!dirPrefix) continue;
    item.parent = !byStem.has(`${item.type}/${dirPrefix}/index`) && byStem.has(`${item.type}/${dirPrefix}`)
      ? dirPrefix
      : `${dirPrefix}/index`;
  }
  return entries;
}
