import { checkFolderCaseCollision, parentDirOfStem } from './ids.js';
import { fail, normalizeStem, validateMetadata } from './metadata.js';
import { computePermalinkRoute } from './patterns.js';
import { matchReservedPath, SLUG_RE } from './registry.js';

/** Map a file under docsRoot to its immutable source identity and public route. */
export function documentIdentity(
  path,
  { docsRoot = 'docs', postTypes = {}, reserved = ['assets', 'pagefind'], date = null } = {},
) {
  const prefix = docsRoot.replace(/\/$/, '') + '/';
  if (!path.startsWith(prefix) || !/\.md$/i.test(path))
    fail(path, 1, `Expected ${prefix}<folder>/<stem>.md`);
  const [folder, ...parts] = path.slice(prefix.length, -3).split('/');
  if (!SLUG_RE.test(folder)) {
    fail(path, 1, `Invalid folder "${folder}". Use lowercase letters, digits and interior hyphens`);
  }
  const typeDef = postTypes[folder];
  const type = folder === 'pages' ? 'page' : folder === 'posts' ? 'post' : typeDef?.type;
  if (!type) fail(path, 1, `Unknown type folder ${folder}`);
  const stem = normalizeStem(parts.join('/'), path);
  if (stem.split('/').includes('assets')) fail(path, 1, 'Reserved asset route');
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
  const docsPrefix = (options?.docsRoot ?? 'docs').replace(/\/$/, '') + '/';
  const routes = new Map(),
    byStem = new Map(),
    dirsByFolder = new Map();
  const entries = documents.map(({ path, metadata, lines, locations }) => {
    const validatedMeta = validateMetadata(metadata, path, locations ?? lines);
    const item = {
      ...documentIdentity(path, { ...options, date: validatedMeta.date ?? null }),
      metadata: validatedMeta,
      lines,
    };
    let folderDirs = dirsByFolder.get(item.folder);
    if (!folderDirs) dirsByFolder.set(item.folder, (folderDirs = new Map()));
    const conflictDir = checkFolderCaseCollision(folderDirs, path.slice(docsPrefix.length, -3).split('/').slice(1), path);
    if (conflictDir) {
      fail(path, 1, `Case-only folder collision "${item.folder}/${conflictDir.rawDir}" conflicts with "${item.folder}/${conflictDir.existing.rawDir}" (${conflictDir.existing.owner})`);
    }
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
