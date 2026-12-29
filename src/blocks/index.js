import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CORE_DIRECTIVES, createDirectiveRegistry } from '../content/index.js';

const RESOURCE_FIELDS = {
  editorScript: { filename: 'editor.js', exts: ['.js'], allowArray: true },
  script: { exts: ['.js'], allowArray: true },
  viewScript: { filename: 'view.js', exts: ['.js'], allowArray: true },
  viewScriptModule: { exts: ['.js', '.mjs'], allowArray: true },
  style: { filename: 'style.css', exts: ['.css'], allowArray: true },
  editorStyle: { exts: ['.css'], allowArray: true },
  viewStyle: { exts: ['.css'], allowArray: true },
  render: { filename: 'render.php', exts: ['.php'], allowArray: false },
};
const STRIPPED_STAGING_KEYS = new Set(['gutendocs', '$schema']);
const MAPPING_KEYS = new Set(['directive', 'aliases', 'aliasAttribute', 'required']);
const VALID_ATTRS = Object.freeze({ ok: true });

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOCK_NAME_RE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const STAGE_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const compiledMappings = new WeakMap();
let bundledRegistryCache = null;

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const fmtVal = (value) =>
  value === undefined ? 'undefined' : typeof value === 'number' && !Number.isFinite(value) ? String(value) : JSON.stringify(value);

const fmtField = (field, index) => (index !== null ? `${field}[${index}]` : field);

function blockErr(message, { file = null, target = null, field = null, fix = null, cause } = {}) {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.blockDiagnostic = { file, target, field, fix };
  return err;
}

const invalidFieldErr = (file, target, field, detail, fix) =>
  blockErr(`${file} (${target}): invalid "${field}" - ${detail}. ${fix}`, { file, target, field, fix });

function relativizeRoot(text, rootDir) {
  const str = String(text ?? '');
  if (!rootDir) return str;
  const resolved = resolve(rootDir);
  const nativePrefix = `${resolved.replace(/[\\/]+$/, '')}${sep}`;
  const posixPrefix = `${resolved.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
  const out = str.replaceAll(nativePrefix, '');
  return posixPrefix !== nativePrefix ? out.replaceAll(posixPrefix, '') : out;
}

function toRelPosix(filePath, rootDir, fallback) {
  if (!filePath || typeof filePath !== 'string') return fallback;
  if (rootDir && isAbsolute(filePath)) {
    const rel = relative(rootDir, filePath).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function parseBlockRegistryError(err, { rootDir = null, fallbackFile = 'blocks' } = {}) {
  const rawMsg = err?.message || String(err);
  const d = err?.blockDiagnostic ?? null;
  const sFile = d?.file ?? err?.file ?? null;
  const sTarget = d?.target ?? err?.target ?? null;
  const sField = d?.field ?? err?.field ?? null;
  const sFix = d?.fix ?? err?.fix ?? null;

  if (sFile || sTarget || sField || sFix) {
    let body = rawMsg;
    if (sFile) {
      const targetPrefix = sTarget ? `${sFile} (${sTarget}): ` : null;
      if (targetPrefix && body.startsWith(targetPrefix)) body = body.slice(targetPrefix.length);
      else if (body.startsWith(`${sFile}: `)) body = body.slice(sFile.length + 2);
    }
    body = relativizeRoot(body, rootDir);
    const fix = sFix ? relativizeRoot(sFix, rootDir) : null;
    if (fix && body.endsWith(` ${fix}`)) body = body.slice(0, -(fix.length + 1));
    return {
      file: sFile ? toRelPosix(sFile, rootDir, fallbackFile) : fallbackFile,
      target: sTarget,
      field: sField,
      message: sTarget && !body.startsWith(`${sTarget}: `) ? `${sTarget}: ${body}` : body,
      fix,
    };
  }

  const idx = rawMsg.indexOf(': ');
  const prefix = idx > 0 ? rawMsg.slice(0, idx) : '';
  const body = idx > 0 ? rawMsg.slice(idx + 2) : rawMsg;
  const match = /^(.*?)\s+\(([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)\)$/.exec(prefix);
  if (match) {
    return {
      file: toRelPosix(match[1], rootDir, fallbackFile),
      target: match[2],
      field: null,
      message: `${match[2]}: ${relativizeRoot(body, rootDir)}`,
      fix: null,
    };
  }
  return {
    file: prefix && isAbsolute(prefix) ? toRelPosix(prefix, rootDir, fallbackFile) : fallbackFile,
    target: null,
    field: null,
    message: relativizeRoot(prefix && isAbsolute(prefix) ? body : rawMsg, rootDir),
    fix: null,
  };
}

function readJsonObj(file, target = null) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (isObj(value)) return value;
    throw new Error('Expected a JSON object');
  } catch (cause) {
    throw blockErr(`${file}: ${cause.message}`, {
      file,
      target,
      fix: `Fix JSON syntax in ${file} so it contains a valid JSON object.`,
      cause,
    });
  }
}

function inspectTree(targetPath, cache = null) {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    throw blockErr(`${targetPath}: symbolic links are not allowed in blocks/`, {
      file: targetPath,
      fix: 'Replace the symbolic link with a regular file or directory inside blocks/.',
    });
  }
  if (stat.isDirectory()) {
    const entries = readdirSync(targetPath).sort();
    cache?.set(resolve(targetPath), new Set(entries));
    for (const entry of entries) inspectTree(join(targetPath, entry), cache);
    return entries;
  }
  if (!stat.isFile()) {
    throw blockErr(`${targetPath}: expected a regular file`, {
      file: targetPath,
      fix: 'Remove non-regular files from blocks/.',
    });
  }
}

function matchesType(type, value) {
  switch (type) {
    case 'array': return Array.isArray(value);
    case 'object': return isObj(value);
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'null': return value === null;
    default: return !type || typeof value === type;
  }
}

function accepts(schema, value) {
  if (!isObj(schema)) return true;
  if (Array.isArray(schema.enum) && !schema.enum.some((opt) => isDeepStrictEqual(opt, value))) return false;
  if (Array.isArray(schema.type)) return schema.type.some((type) => matchesType(type, value));
  return matchesType(schema.type, value);
}

function resolveDeclaredAsset({ rawSpec, field, index, exts, directory, resolvedDir, file, name, cache }) {
  const label = fmtField(field, index);
  const primaryExt = exts[0];
  const extLabel = exts.length === 1 ? `"${primaryExt}"` : exts.map((ext) => `"${ext}"`).join(' or ');
  const defaultFix = `Use a relative "file:./...${primaryExt}" path inside the block folder without dot-prefixed segments.`;
  const fail = (detail, fix = defaultFix) => invalidFieldErr(file, name, label, detail, fix);

  if (!nonempty(rawSpec)) throw fail(`expected a non-empty "file:./...${primaryExt}" string, got ${fmtVal(rawSpec)}`);
  if (CONTROL_CHAR_RE.test(rawSpec)) throw fail(`asset path ${JSON.stringify(rawSpec)} contains control characters`);
  if (rawSpec.includes('\\')) throw fail(`asset path "${rawSpec}" must use forward slashes instead of backslashes`);

  if (!rawSpec.startsWith('file:./')) {
    let reason = `asset path "${rawSpec}" must start with "file:./"`;
    if (/^(?:https?:|\/\/)/i.test(rawSpec)) reason = `remote URL "${rawSpec}" is not allowed in blocks/`;
    else if (rawSpec.startsWith('file:/') || rawSpec.startsWith('/')) reason = `absolute path "${rawSpec}" is not allowed`;
    else if (rawSpec.startsWith('file:../') || rawSpec.startsWith('../')) reason = `path "${rawSpec}" escapes the block folder`;
    else if (rawSpec.startsWith('file:')) reason = `asset path "${rawSpec}" must start with literal "file:./"`;
    throw fail(reason);
  }

  const rel = rawSpec.slice(7);
  if (!rel) throw fail(`asset path "${rawSpec}" is missing a relative filename`);
  if (/[?#%:]/.test(rel)) {
    throw fail(`asset path "${rawSpec}" must not contain queries, fragments, percent-escapes, or colons`);
  }

  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg) throw fail(`asset path "${rawSpec}" contains an empty path segment`);
    if (seg.startsWith('.')) {
      const kind = seg === '.' || seg === '..' ? 'disallowed traversal or noncanonical' : 'hidden dot-prefixed';
      throw fail(`asset path "${rawSpec}" uses ${kind} segment "${seg}"`);
    }
  }

  const filename = segments.at(-1);
  if (!exts.some((ext) => filename.endsWith(ext))) {
    throw fail(`asset "${rawSpec}" must end with ${extLabel}`, `Use a relative "file:./...${primaryExt}" path for "${field}".`);
  }
  if (!resolve(resolvedDir, ...segments).startsWith(resolvedDir + sep)) {
    throw fail(`asset path "${rawSpec}" escapes the block folder`);
  }

  // inspectTree already verified no symlinks or non-regular files exist under resolvedDir
  // and populated `cache` with every directory's exact entry set.
  let cursor = resolvedDir;
  const missingFix = `Create "${rel}" inside the block folder or update "${field}" in block.json.`;
  const missingErr = () =>
    blockErr(
      `${join(directory, ...segments)}: missing asset referenced by "${label}" ("${rawSpec}") in ${file} (${name}). ${missingFix}`,
      { file, target: name, field: label, fix: missingFix },
    );

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const entries = cache.get(cursor);
    if (!entries?.has(seg)) {
      const lower = seg.toLowerCase();
      const match = entries ? [...entries].find((e) => e.toLowerCase() === lower) : null;
      if (match) {
        throw fail(
          `asset path "${rawSpec}" does not match exact on-disk spelling ("${match}" vs "${seg}")`,
          `Update "${label}" in block.json to match exact on-disk casing ("${match}").`,
        );
      }
      throw missingErr();
    }

    cursor = join(cursor, seg);
    const isDir = cache.has(cursor);
    if (i < segments.length - 1) {
      if (!isDir) throw missingErr();
    } else if (isDir) {
      throw fail(`asset "${rawSpec}" (${cursor}) is not a regular file`, `Point "${label}" to a regular ${extLabel} file inside the block folder.`);
    }
  }

  return join(directory, ...segments);
}

function resolveBlockAssets({ directory, resolvedDir, file, name, metadata, cache }) {
  const rootEntries = cache.get(resolvedDir);
  const files = {};
  const discoveredAssets = {};
  const owners = new Map();

  const fmtOwner = (owner) =>
    `"${fmtField(owner.field, owner.index)}" (${owner.discovered ? `auto-discovered "${owner.spec}"` : `"${owner.spec}"`})`;

  const claim = (absPath, owner) => {
    const key = resolve(absPath);
    if (owners.has(key)) {
      const fix = 'Reference each asset file at most once per block.';
      throw blockErr(
        `${file} (${name}): duplicate asset "${owner.spec}" claimed by both ${fmtOwner(owners.get(key))} and ${fmtOwner(owner)}. ${fix}`,
        { file, target: name, field: fmtField(owner.field, owner.index), fix },
      );
    }
    owners.set(key, owner);
  };

  for (const [field, { filename, exts, allowArray }] of Object.entries(RESOURCE_FIELDS)) {
    if (!Object.hasOwn(metadata, field)) {
      if (filename && rootEntries?.has(filename)) {
        const spec = `file:./${filename}`;
        const candidate = join(directory, filename);
        if (cache.has(join(resolvedDir, filename))) {
          const fix = allowArray
            ? `Replace "${filename}" with a regular file or set "${field}": [] in block.json to disable auto-discovery.`
            : `Replace "${filename}" with a regular file or remove it from the block folder.`;
          throw invalidFieldErr(file, name, field, `discovered asset "${spec}" (${candidate}) is not a regular file`, fix);
        }
        claim(candidate, { field, index: null, spec, discovered: true });
        files[field] = candidate;
        discoveredAssets[field] = spec;
      }
      continue;
    }

    const raw = metadata[field];
    const isArr = Array.isArray(raw);
    if (typeof raw !== 'string' && (!allowArray || !isArr)) {
      throw invalidFieldErr(
        file,
        name,
        field,
        allowArray
          ? `expected a string or array of "file:./...${exts[0]}" paths, got ${fmtVal(raw)}`
          : `expected a "file:./...${exts[0]}" string, got ${fmtVal(raw)}`,
        allowArray
          ? `Set "${field}" to a "file:./...${exts[0]}" string, an array of strings (or [] to disable), or omit it.`
          : `Set "${field}" to a "file:./...${exts[0]}" string or omit it.`,
      );
    }
    if (isArr && raw.length === 0) continue;

    const resolved = (isArr ? raw : [raw]).map((spec, idx) => {
      const index = isArr ? idx : null;
      const abs = resolveDeclaredAsset({ rawSpec: spec, field, index, exts, directory, resolvedDir, file, name, cache });
      claim(abs, { field, index, spec, discovered: false });
      return abs;
    });
    files[field] = isArr && resolved.length > 1 ? resolved : resolved[0];
  }

  if (Object.hasOwn(metadata, 'variations') && typeof metadata.variations === 'string') {
    const abs = resolveDeclaredAsset({
      rawSpec: metadata.variations,
      field: 'variations',
      index: null,
      exts: ['.php'],
      directory,
      resolvedDir,
      file,
      name,
      cache,
    });
    claim(abs, { field: 'variations', index: null, spec: metadata.variations, discovered: false });
    files.variations = abs;
  }

  return { files, discoveredAssets };
}

function compileMapping({ directory, name, metadata, mapping }) {
  const dir = nonempty(directory) ? directory : '<block>';
  const file = join(dir, 'block.json');
  const fail = (sub, detail, fix) => invalidFieldErr(file, name, sub ? `gutendocs.${sub}` : 'gutendocs', detail, fix);
  const failAttr = (k, detail, fix) => invalidFieldErr(file, name, `attributes.${k}`, detail, fix);

  if (!isObj(mapping)) {
    throw fail('', 'expected a JSON object', 'Set "gutendocs" to a JSON object with "directive", or omit "gutendocs" for a block without directive syntax.');
  }

  for (const key of Object.keys(mapping)) {
    if (!MAPPING_KEYS.has(key)) {
      throw fail(key, `unknown gutendocs key "${key}"`, 'Allowed keys inside "gutendocs": directive, aliases, aliasAttribute, required.');
    }
    if (mapping[key] === null) {
      throw fail(key, 'explicit null is not allowed in configuration', `Omit "gutendocs.${key}" or provide a valid value.`);
    }
  }

  if (!Object.hasOwn(mapping, 'directive')) {
    throw fail('directive', 'missing required key "directive"', 'Set "gutendocs.directive" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
  }
  if (typeof mapping.directive !== 'string' || !SLUG_RE.test(mapping.directive)) {
    throw fail('directive', `invalid directive slug ${JSON.stringify(mapping.directive)}`, 'Set "gutendocs.directive" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
  }

  const aliases = Object.hasOwn(mapping, 'aliases') ? mapping.aliases : [];
  if (!Array.isArray(aliases)) {
    throw fail('aliases', 'expected an array of directive slugs', 'Provide an array of lowercase slugs matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
  }
  const localSlugs = new Set([mapping.directive]);
  for (const alias of aliases) {
    if (typeof alias !== 'string' || !SLUG_RE.test(alias)) {
      throw fail('aliases', `invalid directive alias ${JSON.stringify(alias)}`, 'Each alias must be a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
    }
    if (localSlugs.has(alias)) {
      throw fail('aliases', `duplicate directive slug "${alias}"`, 'Choose a globally unique directive slug across all blocks and aliases.');
    }
    localSlugs.add(alias);
  }

  if (Object.hasOwn(metadata ?? {}, 'attributes') && !isObj(metadata.attributes)) {
    throw invalidFieldErr(file, name, 'attributes', 'expected a JSON object', 'Declare "attributes" as a JSON object in block.json.');
  }
  const schemas = metadata?.attributes ?? {};
  for (const [key, schema] of Object.entries(schemas)) {
    if (isObj(schema) && Object.hasOwn(schema, 'source')) {
      throw failAttr(key, `attribute "${key}" declares "source", but mapped directives require comment attributes`, 'Remove "source" from block.json attributes or remove "gutendocs" from block.json.');
    }
  }

  const required = Object.hasOwn(mapping, 'required') ? mapping.required : [];
  if (!Array.isArray(required)) {
    throw fail('required', 'expected an array of declared attribute names', 'List attribute names declared in block.json.');
  }
  for (const key of required) {
    if (typeof key !== 'string' || !Object.hasOwn(schemas, key)) {
      throw fail('required', `attribute ${JSON.stringify(key)} is not declared in block.json`, 'Reference only exact attribute names declared in block.json.');
    }
  }

  const slugs = [mapping.directive, ...aliases];
  let aliasAttribute;
  if (Object.hasOwn(mapping, 'aliasAttribute')) {
    aliasAttribute = mapping.aliasAttribute;
    if (typeof aliasAttribute !== 'string' || !Object.hasOwn(schemas, aliasAttribute)) {
      throw fail('aliasAttribute', `attribute ${JSON.stringify(aliasAttribute)} is not declared in block.json`, 'Set "gutendocs.aliasAttribute" to a declared attribute in block.json that accepts every directive slug.');
    }
    for (const slug of slugs) {
      if (!accepts(schemas[aliasAttribute], slug)) {
        throw fail('aliasAttribute', `attribute "${aliasAttribute}" does not accept directive slug "${slug}"`, `Update the block.json schema for "${aliasAttribute}" so it accepts "${slug}".`);
      }
    }
  }

  const missingableRequired = required.filter(
    (key) => !(isObj(schemas[key]) && Object.hasOwn(schemas[key], 'default')),
  );
  const validSchemas = metadata?.supports?.customClassName !== false && !Object.hasOwn(schemas, 'className')
    ? { ...schemas, className: { type: 'string' } }
    : schemas;

  const resolveAttributes = (rawAttrs) => {
    const input = isObj(rawAttrs) ? rawAttrs : {};
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(validSchemas, key)) {
        return {
          ok: false,
          kind: 'unknown',
          key,
          reason: `attribute "${key}" is not declared in block.json`,
          hint: `Remove "${key}" from the block or declare it under "attributes" in ${file}.`,
        };
      }
      const schema = validSchemas[key];
      if (!isObj(schema)) continue;
      const badEnum = Array.isArray(schema.enum) && !schema.enum.some((opt) => isDeepStrictEqual(opt, value));
      const badType = !badEnum && (Array.isArray(schema.type)
        ? !schema.type.some((type) => matchesType(type, value))
        : !matchesType(schema.type, value));
      if (badEnum || badType) {
        const expected = badEnum
          ? `one of ${schema.enum.map((opt) => JSON.stringify(opt)).join(', ')}`
          : Array.isArray(schema.type)
            ? `one of types ${schema.type.map((t) => `"${t}"`).join(', ')}`
            : `type "${schema.type}"`;
        return {
          ok: false,
          kind: 'invalid-value',
          key,
          reason: `expected ${expected}, got ${fmtVal(value)}`,
          hint: `Update "${key}" to match the block.json schema (${expected}).`,
        };
      }
    }

    for (const reqKey of missingableRequired) {
      if (!Object.hasOwn(input, reqKey)) {
        return {
          ok: false,
          kind: 'missing-required',
          key: reqKey,
          reason: `required attribute "${reqKey}" is missing and has no default in block.json`,
          hint: `Supply "${reqKey}" on the block or define a "default" for it in ${file}.`,
        };
      }
    }
    return VALID_ATTRS;
  };

  return {
    file,
    directive: mapping.directive,
    aliases,
    aliasAttribute,
    required,
    slugs,
    resolveAttributes,
    validate: (attrs) => resolveAttributes(attrs).ok,
  };
}

function buildStagedMetadata(rawMetadata, discoveredAssets = null) {
  const staged = {};
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (!STRIPPED_STAGING_KEYS.has(key)) staged[key] = value;
  }
  if (discoveredAssets) Object.assign(staged, discoveredAssets);
  return staged;
}

function readBlock(directory, slug, builtin, cache) {
  const resolvedDir = resolve(directory);
  const file = join(directory, 'block.json');
  const metadata = readJsonObj(file);
  const { name } = metadata;

  if (!builtin && typeof name === 'string' && /^(core|core-embed)\//.test(name)) {
    throw blockErr(`${file}: reserved WordPress block namespace ${name}`, {
      file,
      target: name,
      field: 'name',
      fix: 'Use a custom namespace (for example "my-docs/hint") instead of core/ or core-embed/.',
    });
  }
  if (typeof name !== 'string' || !BLOCK_NAME_RE.test(name)) {
    throw blockErr(`${file}: expected valid block "name" in namespace/name format`, {
      file,
      target: null,
      field: 'name',
      fix: 'Set "name" in block.json to a lowercase "namespace/block-name" string.',
    });
  }

  if (cache.get(resolvedDir)?.has('gutendocs.json')) {
    const sidecarPath = join(directory, 'gutendocs.json');
    throw blockErr(
      `${sidecarPath} (${name}): block-local gutendocs.json sidecars are not supported; move directive mapping into "gutendocs" in block.json.`,
      {
        file: sidecarPath,
        target: name,
        field: 'gutendocs',
        fix: 'Move the directive mapping into "gutendocs" inside block.json and delete the block-local gutendocs.json.',
      },
    );
  }

  for (const key of MAPPING_KEYS) {
    if (!Object.hasOwn(metadata, key)) continue;
    throw invalidFieldErr(
      file,
      name,
      key,
      'misplaced mapping key at root of block.json',
      `Move root "${key}" into the "gutendocs" object in block.json as "gutendocs.${key}".`,
    );
  }

  const { files, discoveredAssets } = resolveBlockAssets({ directory, resolvedDir, file, name, metadata, cache });
  const hasInline = Object.hasOwn(metadata, 'gutendocs');
  const mapping = hasInline ? metadata.gutendocs : null;
  const compiled = hasInline ? compileMapping({ directory, name, metadata, mapping }) : null;

  const plugin = {
    name,
    slug,
    directory: resolvedDir,
    builtin,
    metadata: buildStagedMetadata(metadata, discoveredAssets),
    files,
    mapping,
    resolveAttributes: compiled?.resolveAttributes ?? null,
  };
  if (compiled) compiledMappings.set(plugin, compiled);
  return plugin;
}

export function buildDirectives(blocks) {
  const entries = [];
  const slugOwners = new Map();

  for (const [slug, mapping] of Object.entries(CORE_DIRECTIVES)) {
    slugOwners.set(slug, mapping.name);
    entries.push([slug, mapping]);
  }

  for (const plugin of blocks.values()) {
    if (!plugin.mapping) continue;
    const compiled = compiledMappings.get(plugin) ?? compileMapping({
      directory: plugin.directory,
      name: plugin.name,
      metadata: plugin.metadata,
      mapping: plugin.mapping,
    });

    for (const slug of compiled.slugs) {
      if (slugOwners.has(slug)) {
        const rawField = slug === compiled.directive && slugOwners.get(slug) !== plugin.name ? 'directive' : 'aliases';
        throw invalidFieldErr(
          compiled.file,
          plugin.name,
          `gutendocs.${rawField}`,
          `duplicate directive slug "${slug}" (already registered by "${slugOwners.get(slug)}")`,
          'Choose a globally unique directive slug across all blocks and aliases.',
        );
      }
      slugOwners.set(slug, plugin.name);
      const defaults = compiled.aliasAttribute ? { [compiled.aliasAttribute]: slug } : {};
      entries.push([slug, { name: plugin.name, defaults, validate: compiled.validate }]);
    }
  }

  return createDirectiveRegistry(entries);
}

function copyBlockDir(srcDir, dstDir, isRoot, blockName) {
  for (const child of readdirSync(srcDir).sort()) {
    if (isRoot && child === 'block.json') continue;
    const src = join(srcDir, child);
    const dst = join(dstDir, child);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink()) {
      throw blockErr(`${src}: symbolic links are not allowed in blocks/`, {
        file: src,
        target: blockName,
        fix: 'Replace the symbolic link with a regular file or directory.',
      });
    }
    if (stat.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyBlockDir(src, dst, false, blockName);
    } else if (stat.isFile()) {
      copyFileSync(src, dst);
    } else {
      throw blockErr(`${src}: expected a regular file`, {
        file: src,
        target: blockName,
        fix: 'Remove non-regular files from the block directory.',
      });
    }
  }
}

export function stageLightweightBlocks(blocks, targetDir) {
  if (!nonempty(targetDir)) throw blockErr('stageLightweightBlocks requires a non-empty targetDir.');

  const seenSlugs = new Map();
  const prepared = [];
  for (const entry of Array.from(blocks ?? [])) {
    if (!isObj(entry)) throw blockErr('stageLightweightBlocks: invalid block entry (expected an object).');
    const { slug, dirPath } = entry;
    const label = entry.name ?? slug;
    if (!nonempty(slug) || !STAGE_SLUG_RE.test(slug) || slug.includes('..')) {
      throw blockErr(`Invalid staged block slug ${JSON.stringify(slug)}.`, { target: entry.name ?? null });
    }

    const slugKey = slug.toLowerCase();
    if (seenSlugs.has(slugKey)) {
      const prev = seenSlugs.get(slugKey);
      throw blockErr(
        `Staged block slug collision "${slug}" between "${prev.name}" (${prev.dirPath}) and "${label}" (${dirPath}).`,
        { file: dirPath ?? null, target: label },
      );
    }

    const rawMetadata = entry.metadata;
    if (!isObj(rawMetadata) || !nonempty(dirPath)) {
      throw blockErr(`Block "${label}" is missing metadata or dirPath for staging.`, { file: dirPath ?? null, target: label });
    }

    const stat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!stat) throw blockErr(`${dirPath}: block source directory does not exist.`, { file: dirPath, target: label });
    if (stat.isSymbolicLink()) {
      throw blockErr(`${dirPath}: symbolic links are not allowed in blocks/`, { file: dirPath, target: label });
    }
    if (!stat.isDirectory()) throw blockErr(`${dirPath}: expected a block directory`, { file: dirPath, target: label });

    const normalizedMetadata = buildStagedMetadata(rawMetadata);
    const item = { slug, name: entry.name ?? normalizedMetadata.name ?? slug, dirPath, normalizedMetadata };
    seenSlugs.set(slugKey, item);
    prepared.push(item);
  }

  mkdirSync(targetDir, { recursive: true });
  return prepared.map((item) => {
    const destDir = join(targetDir, item.slug);
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    try {
      copyBlockDir(item.dirPath, destDir, true, item.name);
      const manifestPath = join(destDir, 'block.json');
      writeFileSync(manifestPath, `${JSON.stringify(item.normalizedMetadata, null, 2)}\n`, 'utf8');
      return { slug: item.slug, name: item.name, dirPath: destDir, manifestPath };
    } catch (err) {
      rmSync(destDir, { recursive: true, force: true });
      throw err;
    }
  });
}

function loadBlocksFromRoot(root, builtin, blocks, handleOwners, usedSlugs) {
  if (!builtin && !lstatSync(root, { throwIfNoEntry: false })) return false;
  const cache = new Map();
  const names = inspectTree(root, cache);
  if (!names) throw blockErr(`${root}: expected a blocks directory`, { file: root });
  let added = false;
  for (const dirSlug of names) {
    const directory = join(root, dirSlug);
    if (!cache.has(resolve(directory))) continue;
    if (!SLUG_RE.test(dirSlug)) throw blockErr(`${directory}: invalid block slug`, { file: directory });

    const plugin = readBlock(directory, dirSlug, builtin, cache);
    const manifestFile = join(directory, 'block.json');
    if (blocks.has(plugin.name)) {
      const existing = blocks.get(plugin.name);
      throw blockErr(
        `${directory}: duplicate block name ${plugin.name} (already registered in ${existing.directory}).`,
        { file: manifestFile, target: plugin.name, field: 'name' },
      );
    }
    const handleBase = plugin.name.replace('/', '-');
    if (handleOwners.has(handleBase)) {
      const owner = handleOwners.get(handleBase);
      throw blockErr(
        `${manifestFile} (${plugin.name}): WordPress asset handle collision "${handleBase}" with "${owner.name}" (${owner.directory}) and "${plugin.name}" (${plugin.directory}).`,
        { file: manifestFile, target: plugin.name, field: 'name' },
      );
    }
    plugin.slug = usedSlugs.has(dirSlug) ? plugin.name.replace('/', '--') : dirSlug;
    usedSlugs.add(plugin.slug);
    blocks.set(plugin.name, plugin);
    handleOwners.set(handleBase, plugin);
    added = true;
  }
  return added;
}

function getBundledRegistry() {
  if (!bundledRegistryCache) {
    const blocks = new Map();
    const handleOwners = new Map();
    const usedSlugs = new Set();
    loadBlocksFromRoot(import.meta.dirname, true, blocks, handleOwners, usedSlugs);
    bundledRegistryCache = {
      blocks,
      handleOwners,
      usedSlugs,
      directives: buildDirectives(blocks),
    };
  }
  return bundledRegistryCache;
}

export function discoverBlocks(paths = {}) {
  const bundled = getBundledRegistry();
  const blocks = new Map(bundled.blocks);
  if (!paths.blocks) {
    return { blocks, directives: bundled.directives, fencedCode: 'gutendocs/code' };
  }

  const handleOwners = new Map(bundled.handleOwners);
  const usedSlugs = new Set(bundled.usedSlugs);
  const hasLocal = loadBlocksFromRoot(resolve(paths.blocks), false, blocks, handleOwners, usedSlugs);
  return {
    blocks,
    directives: hasLocal ? buildDirectives(blocks) : bundled.directives,
    fencedCode: 'gutendocs/code',
  };
}
