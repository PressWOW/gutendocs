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
import { createDirectiveRegistry } from '../content/index.js';

export { buildPostContent, formatBlockRenderWarning } from './render.js';

const CONVENTIONAL_ASSETS = {
  editorScript: { filename: 'editor.js', ext: '.js', required: true },
  style: { filename: 'style.css', ext: '.css', required: false },
  viewScript: { filename: 'view.js', ext: '.js', required: false },
};
const UNSUPPORTED_RESOURCE_KEYS = ['render', 'script', 'editorStyle', 'viewStyle', 'viewScriptModule'];
const MISPLACED_ROOT_KEYS = ['directive', 'aliases', 'aliasAttribute', 'required'];
const STRIPPED_STAGING_KEYS = new Set(['gutendocs', '$schema']);
const TYPES = new Set(['string', 'boolean', 'object', 'array', 'integer', 'number', 'null']);
const SIDECAR_KEYS = new Set(['version', 'directive', 'aliases', 'aliasAttribute', 'required', 'render']);
const RENDER_KEYS = new Set(['tag', 'className', 'text', 'data']);
const RENDER_TEXT_KEYS = new Set(['tag', 'attribute']);
const RENDER_TAGS = new Set(['div', 'aside', 'section', 'article', 'blockquote']);
const RENDER_TEXT_TAGS = new Set(['strong', 'span', 'em', 'small', 'p', 'h2', 'h3', 'h4', 'h5', 'h6']);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOCK_NAME_RE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const STAGE_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const CLASS_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const DATA_SUFFIX_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RESERVED_DATA_RE = /^(?:gd|gutendocs|wp|pagefind)(?:-|$)/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const compiledSidecars = new WeakMap();

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const toAutoSuffix = (name) =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[A-Z]/g, (c) => c.toLowerCase());

function fmtVal(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return JSON.stringify(value);
}

function blockErr(message, { file = null, target = null, field = null, fix = null, cause } = {}) {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.blockDiagnostic = { file, target, field, fix };
  if (file !== null) err.file = file;
  if (target !== null) err.target = target;
  if (field !== null) err.field = field;
  if (fix !== null) err.fix = fix;
  return err;
}

function invalidFieldErr(file, target, field, detail, fix) {
  return blockErr(`${file} (${target}): invalid "${field}" - ${detail}. ${fix}`, {
    file,
    target,
    field,
    fix,
  });
}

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
  if (prefix && isAbsolute(prefix)) {
    return {
      file: toRelPosix(prefix, rootDir, fallbackFile),
      target: null,
      field: null,
      message: relativizeRoot(body, rootDir),
      fix: null,
    };
  }
  return {
    file: fallbackFile,
    target: null,
    field: null,
    message: relativizeRoot(rawMsg, rootDir),
    fix: null,
  };
}

function assertAllowedKeys(obj, allowed, fail, { prefix = '', label, allowedHint, nullHint, qualify }) {
  for (const key of Object.keys(obj)) {
    const sub = prefix ? `${prefix}.${key}` : key;
    if (!allowed.has(key)) throw fail(sub, `unknown ${label} key "${key}"`, allowedHint);
    if (obj[key] === null) {
      const display = qualify ? qualify(sub) : sub;
      const fix = nullHint ? nullHint(display) : `Omit "${display}" or provide a valid value.`;
      throw fail(sub, 'explicit null is not allowed in configuration', fix);
    }
  }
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
  if (/\.php$/i.test(targetPath)) {
    throw blockErr(`${targetPath}: PHP belongs in plugins/, outside blocks/`, {
      file: targetPath,
      fix: 'Move PHP files into plugins/, outside blocks/.',
    });
  }
  if (!stat.isFile()) {
    throw blockErr(`${targetPath}: expected a regular file`, {
      file: targetPath,
      fix: 'Remove non-regular files from blocks/.',
    });
  }
}

function accepts(schema, value) {
  if (schema.enum && !schema.enum.some((opt) => isDeepStrictEqual(opt, value))) return false;
  if (schema.type === 'array') return Array.isArray(value);
  if (schema.type === 'object') return isObj(value);
  if (schema.type === 'integer') return Number.isInteger(value);
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (schema.type === 'null') return value === null;
  return !schema.type || typeof value === schema.type;
}

function getDirEntries(dir, cache) {
  let set = cache.get(dir);
  if (!set) {
    set = new Set(readdirSync(dir));
    cache.set(dir, set);
  }
  return set;
}

function resolveDeclaredAsset({
  rawSpec,
  field,
  index,
  ext,
  directory,
  resolvedDir,
  file,
  name,
  cache,
}) {
  const label = index !== null ? `${field}[${index}]` : field;
  const defaultFix = `Use a relative "file:./...${ext}" path inside the block folder without dot-prefixed segments.`;
  const fail = (detail, fix = defaultFix) => invalidFieldErr(file, name, label, detail, fix);

  if (!nonempty(rawSpec)) throw fail(`expected a non-empty "file:./...${ext}" string, got ${fmtVal(rawSpec)}`);
  if (CONTROL_CHAR_RE.test(rawSpec)) throw fail(`asset path ${JSON.stringify(rawSpec)} contains control characters`);
  if (rawSpec.includes('\\')) throw fail(`asset path "${rawSpec}" must use forward slashes instead of backslashes`);

  if (!rawSpec.startsWith('file:./')) {
    let reason = `asset path "${rawSpec}" must start with "file:./"`;
    if (/^(?:https?:|\/\/)/i.test(rawSpec)) reason = `remote URL "${rawSpec}" is not allowed in lightweight blocks`;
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
      const detail = seg === '.' || seg === '..'
        ? `asset path "${rawSpec}" uses disallowed traversal or noncanonical segment "${seg}"`
        : `asset path "${rawSpec}" uses hidden dot-prefixed segment "${seg}"`;
      throw fail(detail);
    }
  }

  const filename = segments.at(-1);
  if (/\.php$/i.test(filename)) {
    throw fail(`PHP file "${rawSpec}" is not allowed in blocks/`, 'PHP belongs in plugins/, outside blocks/.');
  }
  if (!filename.endsWith(ext)) {
    throw fail(`asset "${rawSpec}" must end with "${ext}"`, `Use a relative "file:./...${ext}" path for "${field}".`);
  }
  if (!resolve(resolvedDir, ...segments).startsWith(resolvedDir + sep)) {
    throw fail(`asset path "${rawSpec}" escapes the block folder`);
  }

  let cursor = resolvedDir;
  const missingFix = `Create "${rel}" inside the block folder or update "${field}" in block.json.`;
  const missingErr = () =>
    blockErr(
      `${join(directory, ...segments)}: missing asset referenced by "${label}" ("${rawSpec}") in ${file} (${name}). ${missingFix}`,
      { file, target: name, field: label, fix: missingFix },
    );

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const entries = getDirEntries(cursor, cache);
    if (!entries.has(seg)) {
      const match = [...entries].find((e) => e.toLowerCase() === seg.toLowerCase());
      if (match) {
        throw fail(
          `asset path "${rawSpec}" does not match exact on-disk spelling ("${match}" vs "${seg}")`,
          `Update "${label}" in block.json to match exact on-disk casing ("${match}").`,
        );
      }
      throw missingErr();
    }

    cursor = join(cursor, seg);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) throw missingErr();
    if (stat.isSymbolicLink()) {
      throw blockErr(`${cursor}: symbolic links are not allowed in blocks/`, {
        file: cursor,
        target: name,
        field: label,
        fix: 'Replace the symbolic link with a regular file inside the block folder.',
      });
    }
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) throw missingErr();
    } else if (!stat.isFile()) {
      throw fail(
        `asset "${rawSpec}" (${cursor}) is not a regular file`,
        `Point "${label}" to a regular "${ext}" file inside the block folder.`,
      );
    }
  }

  return join(directory, ...segments);
}

function resolveBlockAssets({ directory, file, name, metadata, cache = new Map() }) {
  const resolvedDir = resolve(directory);
  const rootEntries = getDirEntries(resolvedDir, cache);
  const files = {};
  const resolvedAssetMetadata = {};
  const owners = new Map();

  const fmtOwner = (owner) => {
    const ownerField = owner.index !== null ? `${owner.field}[${owner.index}]` : owner.field;
    return `"${ownerField}" (${owner.discovered ? `auto-discovered "${owner.spec}"` : `"${owner.spec}"`})`;
  };

  const claim = (absPath, owner) => {
    const key = resolve(absPath);
    if (owners.has(key)) {
      const fix = 'Reference each asset file at most once per block.';
      const ownerField = owner.index !== null ? `${owner.field}[${owner.index}]` : owner.field;
      throw blockErr(
        `${file} (${name}): duplicate asset "${owner.spec}" claimed by both ${fmtOwner(owners.get(key))} and ${fmtOwner(owner)}. ${fix}`,
        { file, target: name, field: ownerField, fix },
      );
    }
    owners.set(key, owner);
  };

  for (const [field, { filename, ext, required }] of Object.entries(CONVENTIONAL_ASSETS)) {
    if (!Object.hasOwn(metadata, field)) {
      const spec = `file:./${filename}`;
      const candidate = join(directory, filename);
      if (rootEntries.has(filename)) {
        if (!lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          const fix = required
            ? `Replace "${filename}" with a regular file or declare "editorScript": "file:./..." in block.json.`
            : `Replace "${filename}" with a regular file or set "${field}": [] in block.json to disable auto-discovery.`;
          throw invalidFieldErr(file, name, field, `discovered asset "${spec}" (${candidate}) is not a regular file`, fix);
        }
        claim(candidate, { field, index: null, spec, discovered: true });
        files[field] = candidate;
        resolvedAssetMetadata[field] = spec;
      } else if (required) {
        const fix = `Create "${filename}" in the block folder or declare "editorScript": "file:./...js" in block.json.`;
        throw blockErr(`${candidate}: missing asset for "${field}" in ${file} (${name}). ${fix}`, {
          file,
          target: name,
          field,
          fix,
        });
      }
      continue;
    }

    const raw = metadata[field];
    if (typeof raw !== 'string' && !Array.isArray(raw)) {
      const fix = required
        ? `Set "${field}" to a "file:./...${ext}" string or non-empty array of strings, or omit it to auto-discover "${filename}".`
        : `Set "${field}" to a "file:./...${ext}" string, an array of strings (or [] to disable), or omit it.`;
      throw invalidFieldErr(file, name, field, `expected a string or array of "file:./...${ext}" paths, got ${fmtVal(raw)}`, fix);
    }

    if (Array.isArray(raw) && raw.length === 0) {
      if (required) {
        const fix = `Provide at least one "file:./...js" entry in "editorScript" or omit it to auto-discover "${filename}".`;
        throw invalidFieldErr(
          file,
          name,
          field,
          'empty array is not allowed because lightweight blocks require an editor script',
          fix,
        );
      }
      resolvedAssetMetadata[field] = [];
      continue;
    }

    const entries = Array.isArray(raw) ? raw.map((item, index) => [item, index]) : [[raw, null]];
    const resolved = entries.map(([spec, index]) => {
      const abs = resolveDeclaredAsset({
        rawSpec: spec,
        field,
        index,
        ext,
        directory,
        resolvedDir,
        file,
        name,
        cache,
      });
      claim(abs, { field, index, spec, discovered: false });
      return abs;
    });
    files[field] = Array.isArray(raw) && resolved.length > 1 ? resolved : resolved[0];
    resolvedAssetMetadata[field] = Array.isArray(raw) ? [...raw] : raw;
  }

  return { files, resolvedAssetMetadata };
}

function validateRenderConfig({ name, schemas, mapping, fail, failAttr, qualify, isInline }) {
  const renderField = qualify('render');
  const renderDataField = qualify('render.data');
  const targetLabel = isInline ? 'block.json' : 'gutendocs.json';
  const explicitRender = Object.hasOwn(mapping, 'render');
  const rawRender = explicitRender ? mapping.render : {};

  if (explicitRender) {
    if (!isObj(rawRender)) {
      throw fail('render', 'expected a JSON object', `Set "${renderField}" to an object with optional keys: tag, className, text, data.`);
    }
    assertAllowedKeys(rawRender, RENDER_KEYS, fail, {
      prefix: 'render',
      label: 'render',
      allowedHint: `Allowed keys inside "${renderField}": tag, className, text, data.`,
      qualify,
    });
  }

  let tag = 'div';
  if (Object.hasOwn(rawRender, 'tag')) {
    if (typeof rawRender.tag !== 'string' || !RENDER_TAGS.has(rawRender.tag)) {
      throw fail(
        'render.tag',
        `unsupported tag ${JSON.stringify(rawRender.tag)}`,
        'Allowed tags (case-sensitive): div, aside, section, article, blockquote.',
      );
    }
    tag = rawRender.tag;
  }

  const generatedClass = `wp-block-${name.replace('/', '-')}`;
  const classes = [generatedClass];
  if (Object.hasOwn(rawRender, 'className')) {
    if (typeof rawRender.className !== 'string') {
      throw fail(
        'render.className',
        'expected a static string of CSS class names',
        'Provide a non-empty string of whitespace-separated class tokens matching ^[A-Za-z_][A-Za-z0-9_-]*$.',
      );
    }
    const tokens = rawRender.className.split(/[ \t\n\f\r]+/).filter(Boolean);
    if (tokens.length === 0) {
      throw fail(
        'render.className',
        'expected at least one CSS class token when supplied',
        `Omit "${qualify('render.className')}" or provide at least one token matching ^[A-Za-z_][A-Za-z0-9_-]*$.`,
      );
    }
    const seen = new Set(classes);
    for (const token of tokens) {
      if (!CLASS_TOKEN_RE.test(token)) {
        throw fail(
          'render.className',
          `invalid CSS class token ${JSON.stringify(token)}`,
          'Each token must match ^[A-Za-z_][A-Za-z0-9_-]*$ with no quotes, spaces, or HTML.',
        );
      }
      if (seen.has(token)) {
        const detail = token === generatedClass
          ? `duplicate class "${token}" (already emitted automatically as the generated block class)`
          : `duplicate class "${token}"`;
        throw fail('render.className', detail, `Remove the duplicate "${token}" token from "${qualify('render.className')}".`);
      }
      seen.add(token);
      classes.push(token);
    }
  }

  let text = null;
  if (Object.hasOwn(rawRender, 'text')) {
    const rt = rawRender.text;
    if (!isObj(rt)) {
      throw fail(
        'render.text',
        'expected a JSON object with "tag" and "attribute"',
        `Set "${qualify('render.text')}" to { "tag": "...", "attribute": "..." }.`,
      );
    }
    assertAllowedKeys(rt, RENDER_TEXT_KEYS, fail, {
      prefix: 'render.text',
      label: 'render.text',
      allowedHint: `Allowed keys inside "${qualify('render.text')}": tag, attribute.`,
      nullHint: (f) => `Provide a valid string for "${f}".`,
      qualify,
    });
    if (!Object.hasOwn(rt, 'tag')) {
      throw fail(
        'render.text.tag',
        'missing required key "tag"',
        `Set "${qualify('render.text.tag')}" to one of: strong, span, em, small, p, h2, h3, h4, h5, h6.`,
      );
    }
    if (typeof rt.tag !== 'string' || !RENDER_TEXT_TAGS.has(rt.tag)) {
      throw fail(
        'render.text.tag',
        `unsupported tag ${JSON.stringify(rt.tag)}`,
        'Allowed tags (case-sensitive): strong, span, em, small, p, h2, h3, h4, h5, h6.',
      );
    }
    if (!Object.hasOwn(rt, 'attribute')) {
      throw fail(
        'render.text.attribute',
        'missing required key "attribute"',
        `Set "${qualify('render.text.attribute')}" to the exact name of a declared string attribute in block.json.`,
      );
    }
    if (typeof rt.attribute !== 'string' || !Object.hasOwn(schemas, rt.attribute)) {
      throw fail(
        'render.text.attribute',
        `attribute ${JSON.stringify(rt.attribute)} is not declared in block.json`,
        'Declare the attribute in block.json with "type": "string" and reference its exact name.',
      );
    }
    if (schemas[rt.attribute].type !== 'string') {
      throw fail(
        'render.text.attribute',
        `attribute "${rt.attribute}" must declare "type": "string" in block.json`,
        `Set "type": "string" on that attribute in block.json or map it via "${renderDataField}" instead.`,
      );
    }
    text = { tag: rt.tag, attribute: rt.attribute };
  }

  const consumed = new Set(text ? [text.attribute] : []);
  const usedSuffixes = new Map();
  const data = [];

  if (Object.hasOwn(rawRender, 'data')) {
    if (!isObj(rawRender.data)) {
      throw fail(
        'render.data',
        'expected a JSON object mapping data-* suffixes to declared attribute names',
        `Set "${renderDataField}" to an object like { "level": "tone" } or omit it.`,
      );
    }
    for (const [suffix, attrName] of Object.entries(rawRender.data)) {
      const f = `render.data.${suffix}`;
      if (attrName === null) {
        throw fail(f, 'explicit null is not allowed in configuration', 'Map each suffix to the exact name of a declared attribute in block.json.');
      }
      if (!DATA_SUFFIX_RE.test(suffix)) {
        throw fail(
          f,
          `invalid data-* suffix ${JSON.stringify(suffix)}`,
          'Use a lowercase kebab-case suffix matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$ without the "data-" prefix.',
        );
      }
      if (RESERVED_DATA_RE.test(suffix)) {
        throw fail(
          f,
          `reserved data-* suffix prefix "${suffix}"`,
          'Avoid reserved prefixes gd, gutendocs, wp, and pagefind (alone or followed by "-").',
        );
      }
      if (typeof attrName !== 'string' || !Object.hasOwn(schemas, attrName)) {
        throw fail(
          f,
          `attribute ${JSON.stringify(attrName)} is not declared in block.json`,
          'Reference the exact name of an attribute declared in block.json.',
        );
      }
      if (consumed.has(attrName)) {
        const detail = text?.attribute === attrName
          ? `attribute "${attrName}" is already mapped to ${qualify('render.text')}`
          : `attribute "${attrName}" is mapped more than once in ${renderDataField}`;
        throw fail(f, detail, `Assign each declared attribute to at most one destination across ${qualify('render.text')} and ${renderDataField}.`);
      }
      consumed.add(attrName);
      usedSuffixes.set(suffix, attrName);
      data.push({ attr: attrName, suffix });
    }
  }

  for (const attrName of Object.keys(schemas)) {
    if (consumed.has(attrName)) continue;
    const suffix = toAutoSuffix(attrName);
    if (!DATA_SUFFIX_RE.test(suffix)) {
      throw failAttr(
        attrName,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" is invalid`,
        `Map "${attrName}" explicitly in "${renderDataField}" in ${targetLabel} to a valid lowercase kebab-case suffix matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$.`,
      );
    }
    if (RESERVED_DATA_RE.test(suffix)) {
      throw failAttr(
        attrName,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" uses a reserved prefix`,
        `Map "${attrName}" explicitly in "${renderDataField}" in ${targetLabel} to a suffix that does not start with gd, gutendocs, wp, or pagefind.`,
      );
    }
    if (usedSuffixes.has(suffix)) {
      throw failAttr(
        attrName,
        `automatic data-* attribute "data-${suffix}" collides with attribute "${usedSuffixes.get(suffix)}"`,
        `Map "${attrName}" or "${usedSuffixes.get(suffix)}" explicitly in "${renderDataField}" in ${targetLabel} to distinct suffixes.`,
      );
    }
    consumed.add(attrName);
    usedSuffixes.set(suffix, attrName);
    data.push({ attr: attrName, suffix });
  }

  return { explicitRender, tag, classAttr: classes.join(' '), text, data };
}

function compileSidecar({
  directory,
  name,
  builtin = false,
  metadata,
  mapping,
  mappingSource = 'sidecar',
  mappingFile = null,
}) {
  const dir = nonempty(directory) ? directory : '<block>';
  const blockFile = join(dir, 'block.json');
  const isInline = mappingSource === 'inline';
  const file = mappingFile ?? (isInline ? blockFile : join(dir, 'gutendocs.json'));
  const fieldPrefix = isInline ? 'gutendocs' : '';
  const qualify = (sub) => (fieldPrefix ? (sub ? `${fieldPrefix}.${sub}` : fieldPrefix) : sub);
  const schemas = metadata?.attributes ?? {};
  const fail = (sub, detail, fix) => invalidFieldErr(file, name, qualify(sub), detail, fix);
  const failAttr = (k, detail, fix) => invalidFieldErr(blockFile, name, `attributes.${k}`, detail, fix);

  if (!isObj(mapping)) {
    const fix = isInline
      ? 'Set "gutendocs" to a JSON object with "version": 1 and "directive", or omit "gutendocs" for a markup-only block.'
      : 'Provide a JSON object with "version": 1 and "directive".';
    throw invalidFieldErr(file, name, isInline ? 'gutendocs' : 'gutendocs.json', 'expected a JSON object', fix);
  }

  assertAllowedKeys(mapping, SIDECAR_KEYS, fail, {
    label: isInline ? 'gutendocs' : 'gutendocs.json',
    allowedHint: isInline
      ? 'Allowed keys inside "gutendocs": version, directive, aliases, aliasAttribute, required, render.'
      : 'Allowed keys: version, directive, aliases, aliasAttribute, required, render.',
    qualify,
  });

  if (mapping.version !== 1) throw fail('version', 'expected version 1', `Set "${qualify('version')}": 1.`);
  if (!Object.hasOwn(mapping, 'directive')) {
    throw fail('directive', 'missing required key "directive"', `Set "${qualify('directive')}" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.`);
  }
  if (typeof mapping.directive !== 'string' || !SLUG_RE.test(mapping.directive)) {
    throw fail(
      'directive',
      `invalid directive slug ${JSON.stringify(mapping.directive)}`,
      `Set "${qualify('directive')}" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.`,
    );
  }

  const aliases = Object.hasOwn(mapping, 'aliases') ? mapping.aliases : [];
  if (!Array.isArray(aliases)) {
    throw fail('aliases', 'expected an array of directive slugs', 'Provide an array of lowercase slugs matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
  }
  for (const alias of aliases) {
    if (typeof alias !== 'string' || !SLUG_RE.test(alias)) {
      throw fail('aliases', `invalid directive alias ${JSON.stringify(alias)}`, 'Each alias must be a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.');
    }
  }

  for (const [key, schema] of Object.entries(schemas)) {
    if (Object.hasOwn(schema, 'source')) {
      const fix = isInline
        ? 'Remove "source" from block.json attributes or remove "gutendocs" from block.json for a markup-only block.'
        : 'Remove "source" from block.json attributes or remove gutendocs.json for a markup-only block.';
      throw failAttr(key, `attribute "${key}" declares "source", but mapped directives require comment attributes`, fix);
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
      throw fail(
        'aliasAttribute',
        `attribute ${JSON.stringify(aliasAttribute)} is not declared in block.json`,
        `Set "${qualify('aliasAttribute')}" to a declared attribute in block.json that accepts every directive slug.`,
      );
    }
    for (const slug of slugs) {
      if (!accepts(schemas[aliasAttribute], slug)) {
        throw fail(
          'aliasAttribute',
          `attribute "${aliasAttribute}" does not accept directive slug "${slug}"`,
          `Update the block.json schema for "${aliasAttribute}" so it accepts "${slug}".`,
        );
      }
    }
  }

  const renderPlan = !builtin || Object.hasOwn(mapping, 'render')
    ? validateRenderConfig({ name, schemas, mapping, fail, failAttr, qualify, isInline })
    : null;
  const defaults = Object.entries(schemas)
    .filter(([, schema]) => Object.hasOwn(schema, 'default'))
    .map(([key, schema]) => [key, schema.default]);

  const resolveAttributes = (rawAttrs) => {
    const input = isObj(rawAttrs) ? rawAttrs : {};
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(schemas, key)) {
        return {
          ok: false,
          kind: 'unknown',
          key,
          reason: `attribute "${key}" is not declared in block.json`,
          hint: `Remove "${key}" from the block or declare it under "attributes" in ${blockFile}.`,
        };
      }
      const schema = schemas[key];
      if (!accepts(schema, value)) {
        const mismatchEnum = schema.enum && !schema.enum.some((opt) => isDeepStrictEqual(opt, value));
        const expected = mismatchEnum
          ? `one of ${schema.enum.map((opt) => JSON.stringify(opt)).join(', ')}`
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

    const resolved = Object.assign(Object.create(null), input);
    for (const [key, defaultValue] of defaults) {
      if (!Object.hasOwn(resolved, key)) resolved[key] = defaultValue;
    }
    for (const reqKey of required) {
      if (!Object.hasOwn(resolved, reqKey)) {
        return {
          ok: false,
          kind: 'missing-required',
          key: reqKey,
          reason: `required attribute "${reqKey}" is missing and has no default in block.json`,
          hint: `Supply "${reqKey}" on the block or define a "default" for it in ${blockFile}.`,
        };
      }
    }
    return { ok: true, attrs: resolved };
  };

  return {
    file,
    mappingSource,
    fieldPrefix,
    directive: mapping.directive,
    aliases,
    aliasAttribute,
    required,
    slugs,
    renderPlan: builtin ? null : renderPlan,
    resolveAttributes,
    validate: (attrs) => resolveAttributes(attrs).ok,
  };
}

function buildStagedMetadata(rawMetadata, resolvedAssetMetadata = null) {
  const staged = {};
  for (const [key, value] of Object.entries(rawMetadata)) {
    if (!STRIPPED_STAGING_KEYS.has(key)) staged[key] = structuredClone(value);
  }
  if (resolvedAssetMetadata) {
    for (const [field, value] of Object.entries(resolvedAssetMetadata)) {
      staged[field] = Array.isArray(value) ? [...value] : value;
    }
  }
  return staged;
}

function readBlock(directory, slug, builtin, cache) {
  const file = join(directory, 'block.json');
  const metadata = readJsonObj(file);
  const { apiVersion, name, title, category, attributes = {} } = metadata;
  const validTarget = typeof name === 'string' && BLOCK_NAME_RE.test(name) ? name : null;

  if (!builtin && typeof name === 'string' && /^(core|core-embed)\//.test(name)) {
    throw blockErr(`${file}: reserved WordPress block namespace ${name}`, {
      file,
      target: name,
      field: 'name',
      fix: 'Use a custom namespace (for example "my-docs/hint") instead of core/ or core-embed/.',
    });
  }
  if (apiVersion !== 3) {
    throw blockErr(`${file}: expected apiVersion 3`, {
      file,
      target: validTarget,
      field: 'apiVersion',
      fix: 'Set "apiVersion": 3 in block.json.',
    });
  }
  if (!nonempty(name) || !validTarget || !nonempty(title) || !nonempty(category) || !isObj(attributes)) {
    throw blockErr(`${file}: expected namespace/name, title, category and attribute schemas`, {
      file,
      target: validTarget,
      fix: 'Provide valid "name" (namespace/name), non-empty "title", non-empty "category", and object "attributes" in block.json.',
    });
  }

  for (const [key, schema] of Object.entries(attributes)) {
    const invalidType = schema?.type === undefined ? !schema?.enum : !TYPES.has(schema.type);
    const invalidEnum = schema?.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0);
    const invalidDefault = isObj(schema) && Object.hasOwn(schema, 'default') && !accepts(schema, schema.default);
    if (!isObj(schema) || invalidType || invalidEnum || invalidDefault) {
      throw blockErr(`${file}: invalid attribute schema for ${key}`, {
        file,
        target: name,
        field: `attributes.${key}`,
        fix: `Declare a valid single JSON type or non-empty enum for "attributes.${key}" in block.json.`,
      });
    }
  }

  for (const field of UNSUPPORTED_RESOURCE_KEYS) {
    if (!Object.hasOwn(metadata, field)) continue;
    const fix = field === 'render'
      ? 'Remove root "render" from block.json (reserved by WordPress for PHP templates) and put static build rendering under "gutendocs.render" or gutendocs.json instead.'
      : `Remove unsupported resource field "${field}" from block.json; lightweight blocks support editorScript, style, and viewScript.`;
    throw blockErr(`${file} (${name}): unsupported resource ${field}. ${fix}`, { file, target: name, field, fix });
  }

  if (Object.hasOwn(metadata, 'variations') && !Array.isArray(metadata.variations)) {
    const fix = 'Use an inline JSON array for "variations" in block.json or omit it.';
    throw blockErr(`${file} (${name}): unsupported resource variations. ${fix}`, {
      file,
      target: name,
      field: 'variations',
      fix,
    });
  }

  const hasInline = Object.hasOwn(metadata, 'gutendocs');
  const sidecarPath = join(directory, 'gutendocs.json');
  const hasSidecar = Boolean(lstatSync(sidecarPath, { throwIfNoEntry: false }));
  if (hasInline && hasSidecar) {
    throw invalidFieldErr(
      file,
      name,
      'gutendocs',
      `defines "gutendocs" in block.json alongside ${sidecarPath}`,
      'Keep one mapping. Remove the inline "gutendocs" key from block.json or delete the block-local gutendocs.json.',
    );
  }

  for (const key of MISPLACED_ROOT_KEYS) {
    if (!Object.hasOwn(metadata, key)) continue;
    throw invalidFieldErr(
      file,
      name,
      key,
      'misplaced mapping key at root of block.json',
      `Move root "${key}" into the "gutendocs" object in block.json as "gutendocs.${key}", or into a block-local gutendocs.json.`,
    );
  }

  const { files, resolvedAssetMetadata } = resolveBlockAssets({ directory, file, name, metadata, cache });
  const mappingSource = hasInline ? 'inline' : hasSidecar ? 'sidecar' : null;
  const mappingFile = hasInline ? file : hasSidecar ? sidecarPath : null;
  const mapping = hasInline ? metadata.gutendocs : hasSidecar ? readJsonObj(sidecarPath, name) : null;
  const compiled = mappingSource
    ? compileSidecar({ directory, name, builtin, metadata, mapping, mappingSource, mappingFile })
    : null;

  const plugin = {
    name,
    slug,
    directory: resolve(directory),
    builtin,
    metadata: buildStagedMetadata(metadata, resolvedAssetMetadata),
    files,
    mapping,
    mappingSource,
    mappingFile,
    renderPlan: compiled?.renderPlan ?? null,
    resolveAttributes: compiled?.resolveAttributes ?? null,
  };
  if (compiled) compiledSidecars.set(plugin, compiled);
  return plugin;
}

export function buildDirectives(blocks) {
  const entries = [];
  const slugOwners = new Map();

  for (const plugin of blocks.values()) {
    if (!plugin.mapping) continue;
    const compiled = compiledSidecars.get(plugin) ?? compileSidecar({
      directory: plugin.directory,
      name: plugin.name,
      builtin: plugin.builtin ?? false,
      metadata: plugin.metadata,
      mapping: plugin.mapping,
      mappingSource: plugin.mappingSource ?? 'sidecar',
      mappingFile: plugin.mappingFile ?? null,
    });

    for (const slug of compiled.slugs) {
      if (slugOwners.has(slug)) {
        const rawField = slug === compiled.directive && slugOwners.get(slug) !== plugin.name
          ? 'directive'
          : 'aliases';
        const field = compiled.fieldPrefix ? `${compiled.fieldPrefix}.${rawField}` : rawField;
        throw invalidFieldErr(
          compiled.file,
          plugin.name,
          field,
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
    if (isRoot && (child === 'block.json' || child === 'gutendocs.json')) continue;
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
      if (/\.php$/i.test(child)) {
        throw blockErr(`${src}: PHP belongs in plugins/, outside blocks/`, {
          file: src,
          target: blockName,
          fix: 'Move PHP files into plugins/, outside blocks/.',
        });
      }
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

    const rawMetadata = entry.metadata ?? entry.blockJson;
    if (!isObj(rawMetadata) || !nonempty(dirPath)) {
      throw blockErr(`Block "${label}" is missing metadata or dirPath for staging.`, {
        file: dirPath ?? null,
        target: label,
      });
    }

    const stat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!stat) throw blockErr(`${dirPath}: block source directory does not exist.`, { file: dirPath, target: label });
    if (stat.isSymbolicLink()) {
      throw blockErr(`${dirPath}: symbolic links are not allowed in blocks/`, { file: dirPath, target: label });
    }
    if (!stat.isDirectory()) throw blockErr(`${dirPath}: expected a block directory`, { file: dirPath, target: label });

    const normalizedMetadata = buildStagedMetadata(rawMetadata);
    const item = {
      slug,
      name: entry.name ?? normalizedMetadata.name ?? slug,
      dirPath,
      normalizedMetadata,
    };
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

export function discoverBlocks(paths = {}) {
  const blocks = new Map();
  const handleOwners = new Map();
  const usedSlugs = new Set();

  function load(root, builtin) {
    if (!builtin && !lstatSync(root, { throwIfNoEntry: false })) return;
    const cache = new Map();
    const names = inspectTree(root, cache);
    if (!names) throw blockErr(`${root}: expected a blocks directory`, { file: root });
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
    }
  }

  load(import.meta.dirname, true);
  if (paths.blocks) load(resolve(paths.blocks), false);
  return { blocks, directives: buildDirectives(blocks), fencedCode: 'gutendocs/code' };
}
