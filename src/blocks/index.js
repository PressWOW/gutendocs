import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDirectiveRegistry } from '../content/index.js';
export { buildPostContent } from './render.js';

const assets = { editorScript: 'editor.js', style: 'style.css', viewScript: 'view.js' };
const types = new Set(['string', 'boolean', 'object', 'array', 'integer', 'number', 'null']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && !!value.trim();

function readJSON(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (object(value)) return value;
    throw new Error('Expected a JSON object');
  } catch (error) {
    throw new Error(file + ': ' + error.message, { cause: error });
  }
}

// Inspect even unreferenced files before staging a directory in WordPress.
function inspect(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(path + ': symbolic links are not allowed in blocks/');
  if (stat.isDirectory()) {
    const entries = readdirSync(path).sort();
    for (const entry of entries) inspect(join(path, entry));
    return entries;
  }
  if (/\.php$/i.test(path)) throw new Error(path + ': PHP belongs in plugins/, outside blocks/');
  if (!stat.isFile()) throw new Error(path + ': expected a regular file');
}

function accepts(schema, value) {
  if (schema.enum && !schema.enum.some((option) => isDeepStrictEqual(option, value))) return false;
  switch (schema.type) {
    case 'array':
      return Array.isArray(value);
    case 'object':
      return object(value);
    case 'integer':
      return Number.isInteger(value);
    case 'null':
      return value === null;
    default:
      return !schema.type || typeof value === schema.type;
  }
}

function readBlock(directory, builtin) {
  const file = join(directory, 'block.json');
  const metadata = readJSON(file);
  const { apiVersion, name, title, category, attributes = {} } = metadata;
  if (!builtin && typeof name === 'string' && /^(core|core-embed)\//.test(name)) {
    throw new Error(file + ': reserved WordPress block namespace ' + name);
  }
  if (apiVersion !== 3) throw new Error(file + ': expected apiVersion 3');
  if (
    !nonempty(name) ||
    !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(name) ||
    !nonempty(title) ||
    !nonempty(category) ||
    !object(attributes)
  ) {
    throw new Error(file + ': expected namespace/name, title, category and attribute schemas');
  }
  for (const [key, schema] of Object.entries(attributes)) {
    if (
      !object(schema) ||
      (schema.type === undefined ? !schema.enum : !types.has(schema.type)) ||
      (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) ||
      ('default' in schema && !accepts(schema, schema.default))
    ) {
      throw new Error(file + ': invalid attribute schema for ' + key);
    }
  }
  const files = {};
  for (const [field, filename] of Object.entries(assets)) {
    if (field !== 'editorScript' && !(field in metadata)) continue;
    if (metadata[field] !== 'file:./' + filename)
      throw new Error(file + ': expected ' + field + ' file:./' + filename);
    const path = join(directory, filename);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(path + ': missing asset');
    files[field] = path;
  }
  for (const field of ['render', 'script', 'editorStyle', 'viewStyle', 'viewScriptModule', 'variations']) {
    if (field in metadata && !(field === 'variations' && Array.isArray(metadata[field]))) {
      throw new Error(file + ': unsupported resource ' + field);
    }
  }
  const sidecar = join(directory, 'gutendocs.json');
  const mapping = lstatSync(sidecar, { throwIfNoEntry: false }) && readJSON(sidecar);
  if (mapping && mapping.version !== 1) throw new Error(sidecar + ': expected version 1');
  return { name, directory, builtin, metadata, files, mapping };
}

export function buildDirectives(blocks) {
  const entries = [];
  for (const { name, directory, metadata, mapping } of blocks.values()) {
    if (!mapping) continue;
    const { directive, aliases = [], aliasAttribute, required = [] } = mapping;
    const schemas = metadata.attributes ?? {};
    if (
      !nonempty(directive) ||
      !Array.isArray(aliases) ||
      !aliases.every(nonempty) ||
      !Array.isArray(required) ||
      !required.every((key) => nonempty(key) && Object.hasOwn(schemas, key)) ||
      Object.values(schemas).some((schema) => 'source' in schema)
    ) {
      throw new Error(
        directory + '/gutendocs.json: expected directive, optional aliases and comment attributes',
      );
    }
    const validate = (attrs) =>
      required.every((key) => Object.hasOwn(attrs, key)) &&
      Object.entries(attrs).every(
        ([key, value]) => Object.hasOwn(schemas, key) && accepts(schemas[key], value),
      );
    for (const slug of [directive, ...aliases]) {
      if (
        aliasAttribute !== undefined &&
        (!nonempty(aliasAttribute) ||
          !Object.hasOwn(schemas, aliasAttribute) ||
          !accepts(schemas[aliasAttribute], slug))
      )
        throw new Error(directory + ': invalid aliasAttribute');
      entries.push([slug, { name, defaults: aliasAttribute ? { [aliasAttribute]: slug } : {}, validate }]);
    }
  }
  return createDirectiveRegistry(entries);
}

/** Pass the registry directly as parseDocument options. paths.blocks is already resolved. */
export function discoverBlocks(paths = {}) {
  const blocks = new Map();
  function load(root, builtin) {
    if (!builtin && !lstatSync(root, { throwIfNoEntry: false })) return;
    const names = inspect(root);
    if (!names) throw new Error(root + ': expected a blocks directory');
    for (const slug of names) {
      const directory = join(root, slug);
      if (!lstatSync(directory).isDirectory()) continue;
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error(directory + ': invalid block slug');
      const plugin = readBlock(directory, builtin);
      if (blocks.has(plugin.name)) throw new Error(directory + ': duplicate block name ' + plugin.name);
      blocks.set(plugin.name, plugin);
    }
  }
  load(import.meta.dirname, true);
  if (paths.blocks) load(resolve(paths.blocks), false);
  return { blocks, directives: buildDirectives(blocks), fencedCode: 'gutendocs/code' };
}
