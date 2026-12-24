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
const UNSUPPORTED_RESOURCE_KEYS = [
  'render',
  'script',
  'editorStyle',
  'viewStyle',
  'viewScriptModule',
];
const MISPLACED_ROOT_MAPPING_KEYS = ['directive', 'aliases', 'aliasAttribute', 'required'];
const STRIPPED_STAGING_KEYS = new Set(['gutendocs', '$schema']);

const types = new Set(['string', 'boolean', 'object', 'array', 'integer', 'number', 'null']);
const sidecarKeys = new Set(['version', 'directive', 'aliases', 'aliasAttribute', 'required', 'render']);
const renderKeys = new Set(['tag', 'className', 'text', 'data']);
const renderTextKeys = new Set(['tag', 'attribute']);
const renderTags = new Set(['div', 'aside', 'section', 'article', 'blockquote']);
const renderTextTags = new Set(['strong', 'span', 'em', 'small', 'p', 'h2', 'h3', 'h4', 'h5', 'h6']);
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const blockNamePattern = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const stageSlugPattern = /^[a-z0-9][a-z0-9._-]*$/i;
const classTokenPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const dataSuffixPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const reservedDataPrefixPattern = /^(?:gd|gutendocs|wp|pagefind)(?:-|$)/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const compiledSidecars = new WeakMap();

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && !!value.trim();

function createBlockError(
  message,
  { file = null, target = null, field = null, fix = null, cause = undefined } = {},
) {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.blockDiagnostic = { file, target, field, fix };
  if (file !== null) err.file = file;
  if (target !== null) err.target = target;
  if (field !== null) err.field = field;
  if (fix !== null) err.fix = fix;
  return err;
}

function relativizeRootPath(text, rootDir) {
  const str = String(text ?? '');
  if (!rootDir) return str;
  const resolvedRoot = resolve(rootDir);
  const posixPrefix = resolvedRoot.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const nativePrefix = resolvedRoot.replace(/[\\/]+$/, '') + sep;
  let out = str.replaceAll(nativePrefix, '');
  if (posixPrefix !== nativePrefix) {
    out = out.replaceAll(posixPrefix, '');
  }
  return out;
}

function toRelativePosix(filePath, rootDir, fallbackFile) {
  if (!filePath || typeof filePath !== 'string') return fallbackFile;
  if (rootDir && isAbsolute(filePath)) {
    const rel = relative(rootDir, filePath).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return rel;
    }
  }
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Parse a block discovery or validation error into normalized relative diagnostic fields.
 *
 * @param {unknown} err
 * @param {{ rootDir?: string | null, fallbackFile?: string }} [options]
 * @returns {{ file: string, target: string | null, field: string | null, message: string, fix: string | null }}
 */
export function parseBlockRegistryError(err, { rootDir = null, fallbackFile = 'blocks' } = {}) {
  const rawMsg = err?.message || String(err);
  const diag = err?.blockDiagnostic ?? null;
  const structuredFile = diag?.file ?? err?.file ?? null;
  const structuredTarget = diag?.target ?? err?.target ?? null;
  const structuredField = diag?.field ?? err?.field ?? null;
  const structuredFix = diag?.fix ?? err?.fix ?? null;

  if (structuredFile || structuredTarget || structuredField || structuredFix) {
    const file = structuredFile ? toRelativePosix(structuredFile, rootDir, fallbackFile) : fallbackFile;
    let body = rawMsg;
    if (structuredFile) {
      const targetPrefix = structuredTarget ? `${structuredFile} (${structuredTarget}): ` : null;
      const plainPrefix = `${structuredFile}: `;
      if (targetPrefix && body.startsWith(targetPrefix)) {
        body = body.slice(targetPrefix.length);
      } else if (body.startsWith(plainPrefix)) {
        body = body.slice(plainPrefix.length);
      }
    }

    body = relativizeRootPath(body, rootDir);
    const fix = structuredFix ? relativizeRootPath(structuredFix, rootDir) : null;
    if (fix && body.endsWith(` ${fix}`)) {
      body = body.slice(0, -(` ${fix}`.length));
    }

    const message =
      structuredTarget && !body.startsWith(`${structuredTarget}: `)
        ? `${structuredTarget}: ${body}`
        : body;

    return {
      file,
      target: structuredTarget,
      field: structuredField,
      message,
      fix,
    };
  }

  const colonIdx = rawMsg.indexOf(': ');
  const prefix = colonIdx > 0 ? rawMsg.slice(0, colonIdx) : '';
  const body = colonIdx > 0 ? rawMsg.slice(colonIdx + 2) : rawMsg;

  const sidecarMatch = /^(.*?)\s+\(([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)\)$/.exec(prefix);
  if (sidecarMatch) {
    const [, rawFile, blockName] = sidecarMatch;
    return {
      file: toRelativePosix(rawFile, rootDir, fallbackFile),
      target: blockName,
      field: null,
      message: `${blockName}: ${relativizeRootPath(body, rootDir)}`,
      fix: null,
    };
  }

  if (prefix && isAbsolute(prefix)) {
    return {
      file: toRelativePosix(prefix, rootDir, fallbackFile),
      target: null,
      field: null,
      message: relativizeRootPath(body, rootDir),
      fix: null,
    };
  }

  return {
    file: fallbackFile,
    target: null,
    field: null,
    message: relativizeRootPath(rawMsg, rootDir),
    fix: null,
  };
}

function formatValue(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return JSON.stringify(value);
}

function mappingError(file, blockName, field, detail, fix) {
  return createBlockError(`${file} (${blockName}): invalid "${field}" - ${detail}. ${fix}`, {
    file,
    target: blockName,
    field,
    fix,
  });
}

function assertObjectKeys(obj, allowedKeys, fail, { prefix = '', label, allowedHint, nullHint, qualify }) {
  for (const key of Object.keys(obj)) {
    const subField = prefix ? `${prefix}.${key}` : key;
    if (!allowedKeys.has(key)) throw fail(subField, `unknown ${label} key "${key}"`, allowedHint);
    if (obj[key] === null) {
      const displayField = qualify ? qualify(subField) : subField;
      throw fail(
        subField,
        'explicit null is not allowed in configuration',
        nullHint ? nullHint(displayField) : `Omit "${displayField}" or provide a valid value.`,
      );
    }
  }
}

function toAutoDataSuffix(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function readJSON(file, target = null) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (object(value)) return value;
    throw new Error('Expected a JSON object');
  } catch (error) {
    throw createBlockError(file + ': ' + error.message, {
      file,
      target,
      fix: `Fix JSON syntax in ${file} so it contains a valid JSON object.`,
      cause: error,
    });
  }
}

// Inspect even unreferenced files before staging a directory in WordPress.
function inspect(targetPath, dirEntriesCache = null) {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    throw createBlockError(targetPath + ': symbolic links are not allowed in blocks/', {
      file: targetPath,
      fix: 'Replace the symbolic link with a regular file or directory inside blocks/.',
    });
  }
  if (stat.isDirectory()) {
    const entries = readdirSync(targetPath).sort();
    dirEntriesCache?.set(resolve(targetPath), new Set(entries));
    for (const entry of entries) inspect(join(targetPath, entry), dirEntriesCache);
    return entries;
  }
  if (/\.php$/i.test(targetPath)) {
    throw createBlockError(targetPath + ': PHP belongs in plugins/, outside blocks/', {
      file: targetPath,
      fix: 'Move PHP files into plugins/, outside blocks/.',
    });
  }
  if (!stat.isFile()) {
    throw createBlockError(targetPath + ': expected a regular file', {
      file: targetPath,
      fix: 'Remove non-regular files from blocks/.',
    });
  }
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
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'null':
      return value === null;
    default:
      return !schema.type || typeof value === schema.type;
  }
}

function getExactDirEntries(dir, cache) {
  let set = cache.get(dir);
  if (!set) {
    set = new Set(readdirSync(dir));
    cache.set(dir, set);
  }
  return set;
}

function findCaseInsensitiveMatch(entries, segment) {
  const lower = segment.toLowerCase();
  for (const existing of entries) {
    if (existing.toLowerCase() === lower) return existing;
  }
  return null;
}

function formatAssetOwner(owner) {
  const label = owner.index !== null ? `${owner.field}[${owner.index}]` : owner.field;
  return owner.discovered
    ? `"${label}" (auto-discovered "${owner.spec}")`
    : `"${label}" ("${owner.spec}")`;
}

function resolveDeclaredAssetPath({
  rawSpec,
  field,
  index,
  ext,
  directory,
  resolvedDir,
  file,
  name,
  dirEntriesCache,
}) {
  const fieldLabel = index !== null ? `${field}[${index}]` : field;
  const assetFix = `Use a relative "file:./...${ext}" path inside the block folder without dot-prefixed segments.`;

  if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - expected a non-empty "file:./...${ext}" string, got ${formatValue(rawSpec)}. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  if (controlCharPattern.test(rawSpec)) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset path ${JSON.stringify(rawSpec)} contains control characters. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  if (rawSpec.includes('\\')) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" must use forward slashes instead of backslashes. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  if (!rawSpec.startsWith('file:./')) {
    let reason = `asset path "${rawSpec}" must start with "file:./"`;
    if (/^(?:https?:|\/\/)/i.test(rawSpec)) {
      reason = `remote URL "${rawSpec}" is not allowed in lightweight blocks`;
    } else if (rawSpec.startsWith('file:/') || rawSpec.startsWith('/')) {
      reason = `absolute path "${rawSpec}" is not allowed`;
    } else if (rawSpec.startsWith('file:../') || rawSpec.startsWith('../')) {
      reason = `path "${rawSpec}" escapes the block folder`;
    } else if (rawSpec.startsWith('file:')) {
      reason = `asset path "${rawSpec}" must start with literal "file:./"`;
    }
    throw createBlockError(`${file} (${name}): invalid "${fieldLabel}" - ${reason}. ${assetFix}`, {
      file,
      target: name,
      field: fieldLabel,
      fix: assetFix,
    });
  }

  const rel = rawSpec.slice('file:./'.length);
  if (!rel) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" is missing a relative filename. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  if (/[?#%:]/.test(rel)) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" must not contain queries, fragments, percent-escapes, or colons. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg) {
      throw createBlockError(
        `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" contains an empty path segment. ${assetFix}`,
        { file, target: name, field: fieldLabel, fix: assetFix },
      );
    }
    if (seg.startsWith('.')) {
      const reason =
        seg === '.' || seg === '..'
          ? `asset path "${rawSpec}" uses disallowed traversal or noncanonical segment "${seg}"`
          : `asset path "${rawSpec}" uses hidden dot-prefixed segment "${seg}"`;
      throw createBlockError(`${file} (${name}): invalid "${fieldLabel}" - ${reason}. ${assetFix}`, {
        file,
        target: name,
        field: fieldLabel,
        fix: assetFix,
      });
    }
  }

  const finalSegment = segments.at(-1);
  if (/\.php$/i.test(finalSegment)) {
    const phpFix = 'PHP belongs in plugins/, outside blocks/.';
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - PHP file "${rawSpec}" is not allowed in blocks/. ${phpFix}`,
      { file, target: name, field: fieldLabel, fix: phpFix },
    );
  }
  if (!finalSegment.endsWith(ext)) {
    const extFix = `Use a relative "file:./...${ext}" path for "${field}".`;
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset "${rawSpec}" must end with "${ext}". ${extFix}`,
      { file, target: name, field: fieldLabel, fix: extFix },
    );
  }

  const absPath = resolve(resolvedDir, ...segments);
  if (!absPath.startsWith(resolvedDir + sep)) {
    throw createBlockError(
      `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" escapes the block folder. ${assetFix}`,
      { file, target: name, field: fieldLabel, fix: assetFix },
    );
  }

  let cursor = resolvedDir;
  for (let s = 0; s < segments.length; s += 1) {
    const seg = segments[s];
    const entries = getExactDirEntries(cursor, dirEntriesCache);
    if (!entries.has(seg)) {
      const caseMatch = findCaseInsensitiveMatch(entries, seg);
      if (caseMatch) {
        const caseFix = `Update "${fieldLabel}" in block.json to match exact on-disk casing ("${caseMatch}").`;
        throw createBlockError(
          `${file} (${name}): invalid "${fieldLabel}" - asset path "${rawSpec}" does not match exact on-disk spelling ("${caseMatch}" vs "${seg}"). ${caseFix}`,
          { file, target: name, field: fieldLabel, fix: caseFix },
        );
      }
      const missingPath = join(directory, ...segments);
      const missingFix = `Create "${rel}" inside the block folder or update "${field}" in block.json.`;
      throw createBlockError(
        `${missingPath}: missing asset referenced by "${fieldLabel}" ("${rawSpec}") in ${file} (${name}). ${missingFix}`,
        { file, target: name, field: fieldLabel, fix: missingFix },
      );
    }
    cursor = join(cursor, seg);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      const missingPath = join(directory, ...segments);
      const missingFix = `Create "${rel}" inside the block folder or update "${field}" in block.json.`;
      throw createBlockError(
        `${missingPath}: missing asset referenced by "${fieldLabel}" ("${rawSpec}") in ${file} (${name}). ${missingFix}`,
        { file, target: name, field: fieldLabel, fix: missingFix },
      );
    }
    if (stat.isSymbolicLink()) {
      throw createBlockError(`${cursor}: symbolic links are not allowed in blocks/`, {
        file: cursor,
        target: name,
        field: fieldLabel,
        fix: 'Replace the symbolic link with a regular file inside the block folder.',
      });
    }
    if (s < segments.length - 1) {
      if (!stat.isDirectory()) {
        const missingPath = join(directory, ...segments);
        const missingFix = `Create "${rel}" inside the block folder or update "${field}" in block.json.`;
        throw createBlockError(
          `${missingPath}: missing asset referenced by "${fieldLabel}" ("${rawSpec}") in ${file} (${name}). ${missingFix}`,
          { file, target: name, field: fieldLabel, fix: missingFix },
        );
      }
    } else if (!stat.isFile()) {
      const nonFileFix = `Point "${fieldLabel}" to a regular "${ext}" file inside the block folder.`;
      throw createBlockError(
        `${file} (${name}): invalid "${fieldLabel}" - asset "${rawSpec}" (${cursor}) is not a regular file. ${nonFileFix}`,
        { file, target: name, field: fieldLabel, fix: nonFileFix },
      );
    }
  }

  return join(directory, ...segments);
}

function resolveBlockAssets({ directory, file, name, metadata, dirEntriesCache = new Map() }) {
  const resolvedDir = resolve(directory);
  const rootEntries = getExactDirEntries(resolvedDir, dirEntriesCache);
  const files = {};
  const resolvedAssetMetadata = {};
  const assetOwners = new Map();

  function claimAsset(absPath, owner) {
    const canonicalPath = resolve(absPath);
    if (assetOwners.has(canonicalPath)) {
      const existing = assetOwners.get(canonicalPath);
      const fix = 'Reference each asset file at most once per block.';
      const fieldLabel = owner.index !== null ? `${owner.field}[${owner.index}]` : owner.field;
      throw createBlockError(
        `${file} (${name}): duplicate asset "${owner.spec}" claimed by both ${formatAssetOwner(existing)} and ${formatAssetOwner(owner)}. ${fix}`,
        { file, target: name, field: fieldLabel, fix },
      );
    }
    assetOwners.set(canonicalPath, owner);
  }

  for (const [field, specInfo] of Object.entries(CONVENTIONAL_ASSETS)) {
    const { filename, ext, required } = specInfo;
    const hasExplicit = Object.hasOwn(metadata, field);

    if (!hasExplicit) {
      const defaultSpec = `file:./${filename}`;
      const candidatePath = join(directory, filename);
      if (rootEntries.has(filename)) {
        const stat = lstatSync(candidatePath, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) {
          const fix = required
            ? `Replace "${filename}" with a regular file or declare "editorScript": "file:./..." in block.json.`
            : `Replace "${filename}" with a regular file or set "${field}": [] in block.json to disable auto-discovery.`;
          throw createBlockError(
            `${file} (${name}): invalid "${field}" - discovered asset "${defaultSpec}" (${candidatePath}) is not a regular file. ${fix}`,
            { file, target: name, field, fix },
          );
        }
        claimAsset(candidatePath, { field, index: null, spec: defaultSpec, discovered: true });
        files[field] = candidatePath;
        resolvedAssetMetadata[field] = defaultSpec;
      } else if (required) {
        const fix = `Create "${filename}" in the block folder or declare "editorScript": "file:./...js" in block.json.`;
        throw createBlockError(
          `${candidatePath}: missing asset for "${field}" in ${file} (${name}). ${fix}`,
          { file, target: name, field, fix },
        );
      }
      continue;
    }

    const rawValue = metadata[field];
    if (typeof rawValue === 'string') {
      const absPath = resolveDeclaredAssetPath({
        rawSpec: rawValue,
        field,
        index: null,
        ext,
        directory,
        resolvedDir,
        file,
        name,
        dirEntriesCache,
      });
      claimAsset(absPath, { field, index: null, spec: rawValue, discovered: false });
      files[field] = absPath;
      resolvedAssetMetadata[field] = rawValue;
      continue;
    }

    if (Array.isArray(rawValue)) {
      if (rawValue.length === 0) {
        if (required) {
          const fix = `Provide at least one "file:./...js" entry in "editorScript" or omit it to auto-discover "${filename}".`;
          throw createBlockError(
            `${file} (${name}): invalid "editorScript" - empty array is not allowed because lightweight blocks require an editor script. ${fix}`,
            { file, target: name, field, fix },
          );
        }
        resolvedAssetMetadata[field] = [];
        continue;
      }

      const resolvedPaths = [];
      for (let i = 0; i < rawValue.length; i += 1) {
        const item = rawValue[i];
        const absPath = resolveDeclaredAssetPath({
          rawSpec: item,
          field,
          index: i,
          ext,
          directory,
          resolvedDir,
          file,
          name,
          dirEntriesCache,
        });
        claimAsset(absPath, { field, index: i, spec: item, discovered: false });
        resolvedPaths.push(absPath);
      }
      files[field] = resolvedPaths.length === 1 ? resolvedPaths[0] : resolvedPaths;
      resolvedAssetMetadata[field] = [...rawValue];
      continue;
    }

    const fix = required
      ? `Set "${field}" to a "file:./...${ext}" string or non-empty array of strings, or omit it to auto-discover "${filename}".`
      : `Set "${field}" to a "file:./...${ext}" string, an array of strings (or [] to disable), or omit it.`;
    throw createBlockError(
      `${file} (${name}): invalid "${field}" - expected a string or array of "file:./...${ext}" paths, got ${formatValue(rawValue)}. ${fix}`,
      { file, target: name, field, fix },
    );
  }

  return { files, resolvedAssetMetadata };
}

function validateRenderConfig({ name, schemas, mapping, fail, failAttr, qualify, isInline }) {
  const renderField = qualify('render');
  const renderClassField = qualify('render.className');
  const renderTextField = qualify('render.text');
  const renderTextTagField = qualify('render.text.tag');
  const renderTextAttrField = qualify('render.text.attribute');
  const renderDataField = qualify('render.data');
  const mappingTargetLabel = isInline ? 'block.json' : 'gutendocs.json';

  const explicitRender = Object.hasOwn(mapping, 'render');
  const rawRender = explicitRender ? mapping.render : {};
  if (explicitRender) {
    if (!object(rawRender)) {
      throw fail(
        'render',
        'expected a JSON object',
        `Set "${renderField}" to an object with optional keys: tag, className, text, data.`,
      );
    }
    assertObjectKeys(rawRender, renderKeys, fail, {
      prefix: 'render',
      label: 'render',
      allowedHint: `Allowed keys inside "${renderField}": tag, className, text, data.`,
      qualify,
    });
  }

  let tag = 'div';
  if (Object.hasOwn(rawRender, 'tag')) {
    if (typeof rawRender.tag !== 'string' || !renderTags.has(rawRender.tag)) {
      throw fail(
        'render.tag',
        `unsupported tag ${JSON.stringify(rawRender.tag)}`,
        'Allowed tags (case-sensitive): div, aside, section, article, blockquote.',
      );
    }
    tag = rawRender.tag;
  }

  const generatedClass = 'wp-block-' + name.replace('/', '-');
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
    if (!tokens.length) {
      throw fail(
        'render.className',
        'expected at least one CSS class token when supplied',
        `Omit "${renderClassField}" or provide at least one token matching ^[A-Za-z_][A-Za-z0-9_-]*$.`,
      );
    }
    const seenClasses = new Set([generatedClass]);
    for (const token of tokens) {
      if (!classTokenPattern.test(token)) {
        throw fail(
          'render.className',
          `invalid CSS class token ${JSON.stringify(token)}`,
          'Each token must match ^[A-Za-z_][A-Za-z0-9_-]*$ with no quotes, spaces, or HTML.',
        );
      }
      if (seenClasses.has(token)) {
        const detail =
          token === generatedClass
            ? `duplicate class "${token}" (already emitted automatically as the generated block class)`
            : `duplicate class "${token}"`;
        throw fail(
          'render.className',
          detail,
          `Remove the duplicate "${token}" token from "${renderClassField}".`,
        );
      }
      seenClasses.add(token);
      classes.push(token);
    }
  }

  let text = null;
  if (Object.hasOwn(rawRender, 'text')) {
    const rawText = rawRender.text;
    if (!object(rawText)) {
      throw fail(
        'render.text',
        'expected a JSON object with "tag" and "attribute"',
        `Set "${renderTextField}" to { "tag": "...", "attribute": "..." }.`,
      );
    }
    assertObjectKeys(rawText, renderTextKeys, fail, {
      prefix: 'render.text',
      label: 'render.text',
      allowedHint: `Allowed keys inside "${renderTextField}": tag, attribute.`,
      nullHint: (field) => `Provide a valid string for "${field}".`,
      qualify,
    });
    if (!Object.hasOwn(rawText, 'tag')) {
      throw fail(
        'render.text.tag',
        'missing required key "tag"',
        `Set "${renderTextTagField}" to one of: strong, span, em, small, p, h2, h3, h4, h5, h6.`,
      );
    }
    if (typeof rawText.tag !== 'string' || !renderTextTags.has(rawText.tag)) {
      throw fail(
        'render.text.tag',
        `unsupported tag ${JSON.stringify(rawText.tag)}`,
        'Allowed tags (case-sensitive): strong, span, em, small, p, h2, h3, h4, h5, h6.',
      );
    }
    if (!Object.hasOwn(rawText, 'attribute')) {
      throw fail(
        'render.text.attribute',
        'missing required key "attribute"',
        `Set "${renderTextAttrField}" to the exact name of a declared string attribute in block.json.`,
      );
    }
    if (typeof rawText.attribute !== 'string' || !Object.hasOwn(schemas, rawText.attribute)) {
      throw fail(
        'render.text.attribute',
        `attribute ${JSON.stringify(rawText.attribute)} is not declared in block.json`,
        'Declare the attribute in block.json with "type": "string" and reference its exact name.',
      );
    }
    if (schemas[rawText.attribute].type !== 'string') {
      throw fail(
        'render.text.attribute',
        `attribute "${rawText.attribute}" must declare "type": "string" in block.json`,
        `Set "type": "string" on that attribute in block.json or map it via "${renderDataField}" instead.`,
      );
    }
    text = { tag: rawText.tag, attribute: rawText.attribute };
  }

  const consumedAttrs = new Set(text ? [text.attribute] : []);
  const usedSuffixes = new Map();
  const data = [];

  if (Object.hasOwn(rawRender, 'data')) {
    const rawData = rawRender.data;
    if (!object(rawData)) {
      throw fail(
        'render.data',
        'expected a JSON object mapping data-* suffixes to declared attribute names',
        `Set "${renderDataField}" to an object like { "level": "tone" } or omit it.`,
      );
    }
    for (const [suffix, attrName] of Object.entries(rawData)) {
      const field = `render.data.${suffix}`;
      if (attrName === null) {
        throw fail(
          field,
          'explicit null is not allowed in configuration',
          'Map each suffix to the exact name of a declared attribute in block.json.',
        );
      }
      if (!dataSuffixPattern.test(suffix)) {
        throw fail(
          field,
          `invalid data-* suffix ${JSON.stringify(suffix)}`,
          'Use a lowercase kebab-case suffix matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$ without the "data-" prefix.',
        );
      }
      if (reservedDataPrefixPattern.test(suffix)) {
        throw fail(
          field,
          `reserved data-* suffix prefix "${suffix}"`,
          'Avoid reserved prefixes gd, gutendocs, wp, and pagefind (alone or followed by "-").',
        );
      }
      if (typeof attrName !== 'string' || !Object.hasOwn(schemas, attrName)) {
        throw fail(
          field,
          `attribute ${JSON.stringify(attrName)} is not declared in block.json`,
          'Reference the exact name of an attribute declared in block.json.',
        );
      }
      if (consumedAttrs.has(attrName)) {
        const detail =
          text && text.attribute === attrName
            ? `attribute "${attrName}" is already mapped to ${renderTextField}`
            : `attribute "${attrName}" is mapped more than once in ${renderDataField}`;
        throw fail(
          field,
          detail,
          `Assign each declared attribute to at most one destination across ${renderTextField} and ${renderDataField}.`,
        );
      }
      consumedAttrs.add(attrName);
      usedSuffixes.set(suffix, attrName);
      data.push({ attr: attrName, suffix });
    }
  }

  for (const attrName of Object.keys(schemas)) {
    if (consumedAttrs.has(attrName)) continue;
    const suffix = toAutoDataSuffix(attrName);
    if (!dataSuffixPattern.test(suffix)) {
      throw failAttr(
        attrName,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" is invalid`,
        `Map "${attrName}" explicitly in "${renderDataField}" in ${mappingTargetLabel} to a valid lowercase kebab-case suffix matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$.`,
      );
    }
    if (reservedDataPrefixPattern.test(suffix)) {
      throw failAttr(
        attrName,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" uses a reserved prefix`,
        `Map "${attrName}" explicitly in "${renderDataField}" in ${mappingTargetLabel} to a suffix that does not start with gd, gutendocs, wp, or pagefind.`,
      );
    }
    if (usedSuffixes.has(suffix)) {
      const existing = usedSuffixes.get(suffix);
      throw failAttr(
        attrName,
        `automatic data-* attribute "data-${suffix}" collides with attribute "${existing}"`,
        `Map "${attrName}" or "${existing}" explicitly in "${renderDataField}" in ${mappingTargetLabel} to distinct suffixes.`,
      );
    }
    consumedAttrs.add(attrName);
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
  const dir = typeof directory === 'string' && directory ? directory : '<block>';
  const blockFile = join(dir, 'block.json');
  const isInline = mappingSource === 'inline';
  const file = mappingFile ?? (isInline ? blockFile : join(dir, 'gutendocs.json'));
  const fieldPrefix = isInline ? 'gutendocs' : '';
  const qualify = (subField) => (fieldPrefix ? (subField ? `${fieldPrefix}.${subField}` : fieldPrefix) : subField);
  const schemas = metadata?.attributes ?? {};

  const fail = (subField, detail, fix) => mappingError(file, name, qualify(subField), detail, fix);
  const failAttr = (attrKey, detail, fix) => mappingError(blockFile, name, `attributes.${attrKey}`, detail, fix);

  if (!object(mapping)) {
    if (isInline) {
      throw mappingError(
        file,
        name,
        'gutendocs',
        'expected a JSON object',
        'Set "gutendocs" to a JSON object with "version": 1 and "directive", or omit "gutendocs" for a markup-only block.',
      );
    }
    throw mappingError(
      file,
      name,
      'gutendocs.json',
      'expected a JSON object',
      'Provide a JSON object with "version": 1 and "directive".',
    );
  }
  assertObjectKeys(mapping, sidecarKeys, fail, {
    label: isInline ? 'gutendocs' : 'gutendocs.json',
    allowedHint: isInline
      ? 'Allowed keys inside "gutendocs": version, directive, aliases, aliasAttribute, required, render.'
      : 'Allowed keys: version, directive, aliases, aliasAttribute, required, render.',
    qualify,
  });

  if (mapping.version !== 1) {
    throw fail('version', 'expected version 1', `Set "${qualify('version')}": 1.`);
  }

  if (!Object.hasOwn(mapping, 'directive')) {
    throw fail(
      'directive',
      'missing required key "directive"',
      `Set "${qualify('directive')}" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.`,
    );
  }
  if (typeof mapping.directive !== 'string' || !slugPattern.test(mapping.directive)) {
    throw fail(
      'directive',
      `invalid directive slug ${JSON.stringify(mapping.directive)}`,
      `Set "${qualify('directive')}" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.`,
    );
  }

  let aliases = [];
  if (Object.hasOwn(mapping, 'aliases')) {
    if (!Array.isArray(mapping.aliases)) {
      throw fail(
        'aliases',
        'expected an array of directive slugs',
        'Provide an array of lowercase slugs matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.',
      );
    }
    for (const alias of mapping.aliases) {
      if (typeof alias !== 'string' || !slugPattern.test(alias)) {
        throw fail(
          'aliases',
          `invalid directive alias ${JSON.stringify(alias)}`,
          'Each alias must be a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.',
        );
      }
    }
    aliases = mapping.aliases;
  }

  for (const [attrKey, schema] of Object.entries(schemas)) {
    if (Object.hasOwn(schema, 'source')) {
      const fix = isInline
        ? 'Remove "source" from block.json attributes or remove "gutendocs" from block.json for a markup-only block.'
        : 'Remove "source" from block.json attributes or remove gutendocs.json for a markup-only block.';
      throw failAttr(
        attrKey,
        `attribute "${attrKey}" declares "source", but mapped directives require comment attributes`,
        fix,
      );
    }
  }

  let required = [];
  if (Object.hasOwn(mapping, 'required')) {
    if (!Array.isArray(mapping.required)) {
      throw fail(
        'required',
        'expected an array of declared attribute names',
        'List attribute names declared in block.json.',
      );
    }
    for (const key of mapping.required) {
      if (typeof key !== 'string' || !Object.hasOwn(schemas, key)) {
        throw fail(
          'required',
          `attribute ${JSON.stringify(key)} is not declared in block.json`,
          'Reference only exact attribute names declared in block.json.',
        );
      }
    }
    required = mapping.required;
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

  const renderPlan =
    !builtin || Object.hasOwn(mapping, 'render')
      ? validateRenderConfig({ name, schemas, mapping, fail, failAttr, qualify, isInline })
      : null;

  const defaultEntries = Object.entries(schemas)
    .filter(([, schema]) => Object.hasOwn(schema, 'default'))
    .map(([key, schema]) => [key, schema.default]);
  const resolveAttributes = (rawAttrs) => {
    const input = object(rawAttrs) ? rawAttrs : {};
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
        const enumFail = schema.enum && !schema.enum.some((option) => isDeepStrictEqual(option, value));
        const expected = enumFail
          ? `one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}`
          : `type "${schema.type}"`;
        return {
          ok: false,
          kind: 'invalid-value',
          key,
          reason: `expected ${expected}, got ${formatValue(value)}`,
          hint: `Update "${key}" to match the block.json schema (${expected}).`,
        };
      }
    }
    const resolved = Object.assign(Object.create(null), input);
    for (const [key, defaultValue] of defaultEntries) {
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
    if (STRIPPED_STAGING_KEYS.has(key)) continue;
    staged[key] = structuredClone(value);
  }
  if (resolvedAssetMetadata) {
    for (const [field, resolvedValue] of Object.entries(resolvedAssetMetadata)) {
      staged[field] = Array.isArray(resolvedValue) ? [...resolvedValue] : resolvedValue;
    }
  }
  return staged;
}

function readBlock(directory, builtin, dirEntriesCache) {
  const file = join(directory, 'block.json');
  const metadata = readJSON(file);
  const { apiVersion, name, title, category, attributes = {} } = metadata;
  if (!builtin && typeof name === 'string' && /^(core|core-embed)\//.test(name)) {
    throw createBlockError(file + ': reserved WordPress block namespace ' + name, {
      file,
      target: name,
      field: 'name',
      fix: 'Use a custom namespace (for example "my-docs/hint") instead of core/ or core-embed/.',
    });
  }
  if (apiVersion !== 3) {
    throw createBlockError(file + ': expected apiVersion 3', {
      file,
      target: typeof name === 'string' && blockNamePattern.test(name) ? name : null,
      field: 'apiVersion',
      fix: 'Set "apiVersion": 3 in block.json.',
    });
  }
  if (
    !nonempty(name) ||
    !blockNamePattern.test(name) ||
    !nonempty(title) ||
    !nonempty(category) ||
    !object(attributes)
  ) {
    throw createBlockError(file + ': expected namespace/name, title, category and attribute schemas', {
      file,
      target: typeof name === 'string' && blockNamePattern.test(name) ? name : null,
      fix: 'Provide valid "name" (namespace/name), non-empty "title", non-empty "category", and object "attributes" in block.json.',
    });
  }
  for (const [key, schema] of Object.entries(attributes)) {
    if (
      !object(schema) ||
      (schema.type === undefined ? !schema.enum : !types.has(schema.type)) ||
      (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) ||
      (Object.hasOwn(schema, 'default') && !accepts(schema, schema.default))
    ) {
      throw createBlockError(file + ': invalid attribute schema for ' + key, {
        file,
        target: name,
        field: `attributes.${key}`,
        fix: `Declare a valid single JSON type or non-empty enum for "attributes.${key}" in block.json.`,
      });
    }
  }

  for (const field of UNSUPPORTED_RESOURCE_KEYS) {
    if (Object.hasOwn(metadata, field)) {
      const fix =
        field === 'render'
          ? 'Remove root "render" from block.json (reserved by WordPress for PHP templates) and put static build rendering under "gutendocs.render" or gutendocs.json instead.'
          : `Remove unsupported resource field "${field}" from block.json; lightweight blocks support editorScript, style, and viewScript.`;
      throw createBlockError(`${file} (${name}): unsupported resource ${field}. ${fix}`, {
        file,
        target: name,
        field,
        fix,
      });
    }
  }
  if (Object.hasOwn(metadata, 'variations') && !Array.isArray(metadata.variations)) {
    const fix = 'Use an inline JSON array for "variations" in block.json or omit it.';
    throw createBlockError(`${file} (${name}): unsupported resource variations. ${fix}`, {
      file,
      target: name,
      field: 'variations',
      fix,
    });
  }

  const hasInlineMapping = Object.hasOwn(metadata, 'gutendocs');
  const sidecarPath = join(directory, 'gutendocs.json');
  const hasSidecarFile = Boolean(lstatSync(sidecarPath, { throwIfNoEntry: false }));

  // Presence-based conflict detection BEFORE parsing either mapping.
  if (hasInlineMapping && hasSidecarFile) {
    const fix =
      'Keep one mapping. Remove the inline "gutendocs" key from block.json or delete the block-local gutendocs.json.';
    throw createBlockError(
      `${file} (${name}): invalid "gutendocs" - defines "gutendocs" in block.json alongside ${sidecarPath}. ${fix}`,
      { file, target: name, field: 'gutendocs', fix },
    );
  }

  // Reject misplaced root mapping keys before deciding whether the block is markup-only.
  for (const key of MISPLACED_ROOT_MAPPING_KEYS) {
    if (Object.hasOwn(metadata, key)) {
      const fix = hasSidecarFile
        ? `Move root "${key}" into the "gutendocs" object as "gutendocs.${key}", or into the existing block-local gutendocs.json.`
        : `Move root "${key}" into the "gutendocs" object in block.json as "gutendocs.${key}", or into a block-local gutendocs.json.`;
      throw createBlockError(
        `${file} (${name}): invalid "${key}" - misplaced mapping key at root of block.json. ${fix}`,
        { file, target: name, field: key, fix },
      );
    }
  }

  const { files, resolvedAssetMetadata } = resolveBlockAssets({
    directory,
    file,
    name,
    metadata,
    dirEntriesCache,
  });

  let mappingSource = null;
  let mappingFile = null;
  let mapping = null;
  let compiled = null;

  if (hasInlineMapping) {
    mappingSource = 'inline';
    mappingFile = file;
    mapping = metadata.gutendocs;
    compiled = compileSidecar({
      directory,
      name,
      builtin,
      metadata,
      mapping,
      mappingSource,
      mappingFile,
    });
  } else if (hasSidecarFile) {
    mappingSource = 'sidecar';
    mappingFile = sidecarPath;
    mapping = readJSON(sidecarPath, name);
    compiled = compileSidecar({
      directory,
      name,
      builtin,
      metadata,
      mapping,
      mappingSource,
      mappingFile,
    });
  }

  const stagedMetadata = buildStagedMetadata(metadata, resolvedAssetMetadata);

  const plugin = {
    name,
    directory,
    builtin,
    metadata: stagedMetadata,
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
    const {
      name,
      directory,
      builtin = false,
      metadata,
      mapping,
      mappingSource = 'sidecar',
      mappingFile = null,
    } = plugin;
    if (!mapping) continue;
    const compiled =
      compiledSidecars.get(plugin) ??
      compileSidecar({ directory, name, builtin, metadata, mapping, mappingSource, mappingFile });
    const { file, fieldPrefix, directive, aliasAttribute, slugs, validate } = compiled;
    for (const slug of slugs) {
      if (slugOwners.has(slug)) {
        const rawField = slug === directive && slugOwners.get(slug) !== name ? 'directive' : 'aliases';
        const field = fieldPrefix ? `${fieldPrefix}.${rawField}` : rawField;
        throw mappingError(
          file,
          name,
          field,
          `duplicate directive slug "${slug}" (already registered by "${slugOwners.get(slug)}")`,
          'Choose a globally unique directive slug across all blocks and aliases.',
        );
      }
      slugOwners.set(slug, name);
      entries.push([slug, { name, defaults: aliasAttribute ? { [aliasAttribute]: slug } : {}, validate }]);
    }
  }
  return createDirectiveRegistry(entries);
}

/**
 * Stage lightweight blocks into `targetDir` without mutating source files.
 * Strips Gutendocs-only keys (`gutendocs`, `$schema`), writes normalized standard WordPress
 * `block.json`, excludes root `gutendocs.json`, preserves nested asset directories, and refuses
 * symlinks and PHP files.
 *
 * @param {Iterable<{ slug: string, name?: string, dirPath: string, metadata?: object, blockJson?: object }>} blocks
 * @param {string} targetDir
 * @returns {Array<{ slug: string, name: string, dirPath: string, manifestPath: string }>}
 */
export function stageLightweightBlocks(blocks, targetDir) {
  if (!nonempty(targetDir)) {
    throw createBlockError('stageLightweightBlocks requires a non-empty targetDir.', {
      fix: 'Provide a destination directory path for staged blocks.',
    });
  }

  const entries = Array.from(blocks ?? []);
  const seenSlugs = new Map();
  const prepared = [];

  for (const entry of entries) {
    if (!object(entry)) {
      throw createBlockError('stageLightweightBlocks: invalid block entry (expected an object).', {
        fix: 'Pass block entries with { slug, name, dirPath, metadata }.',
      });
    }
    const { slug, dirPath } = entry;
    if (!nonempty(slug) || !stageSlugPattern.test(slug) || slug.includes('..')) {
      throw createBlockError(`Invalid staged block slug ${JSON.stringify(slug)}.`, {
        target: entry.name ?? null,
        fix: 'Use a simple single-segment directory slug containing only letters, digits, ".", "_", or "-".',
      });
    }
    const slugKey = slug.toLowerCase();
    if (seenSlugs.has(slugKey)) {
      const existing = seenSlugs.get(slugKey);
      const fix = 'Ensure every staged block resolves to a unique destination directory slug.';
      throw createBlockError(
        `Staged block slug collision "${slug}" between "${existing.name}" (${existing.dirPath}) and "${entry.name ?? slug}" (${dirPath}). ${fix}`,
        { file: dirPath ?? null, target: entry.name ?? slug, fix },
      );
    }

    const rawMetadata = entry.metadata ?? entry.blockJson;
    if (!object(rawMetadata)) {
      throw createBlockError(
        `Block "${entry.name ?? slug}" is missing normalized metadata for staging.`,
        {
          file: dirPath ?? null,
          target: entry.name ?? slug,
          fix: 'Pass block.metadata (or block.blockJson) from discoverBlocks() into stageLightweightBlocks().',
        },
      );
    }

    if (!nonempty(dirPath)) {
      throw createBlockError(`Block "${entry.name ?? slug}" is missing a valid dirPath for staging.`, {
        target: entry.name ?? slug,
        fix: 'Provide the block source directory path in dirPath.',
      });
    }

    const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!dirStat) {
      throw createBlockError(`${dirPath}: block source directory does not exist.`, {
        file: dirPath,
        target: entry.name ?? slug,
        fix: 'Verify the block directory exists before staging.',
      });
    }
    if (dirStat.isSymbolicLink()) {
      throw createBlockError(`${dirPath}: symbolic links are not allowed in blocks/`, {
        file: dirPath,
        target: entry.name ?? slug,
        fix: 'Replace the symbolic link with a regular directory.',
      });
    }
    if (!dirStat.isDirectory()) {
      throw createBlockError(`${dirPath}: expected a block directory`, {
        file: dirPath,
        target: entry.name ?? slug,
        fix: 'Point dirPath to a regular block directory.',
      });
    }

    const normalizedMetadata = buildStagedMetadata(rawMetadata);
    const blockName = entry.name ?? normalizedMetadata.name ?? slug;
    const item = { slug, name: blockName, dirPath, normalizedMetadata };
    seenSlugs.set(slugKey, item);
    prepared.push(item);
  }

  mkdirSync(targetDir, { recursive: true });
  const staged = [];

  for (const item of prepared) {
    const destDir = join(targetDir, item.slug);
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });

    const copyTree = (srcDir, dstDir, isRoot) => {
      const childNames = readdirSync(srcDir).sort();
      for (const childName of childNames) {
        if (isRoot && (childName === 'block.json' || childName === 'gutendocs.json')) {
          continue;
        }
        const srcPath = join(srcDir, childName);
        const dstPath = join(dstDir, childName);
        const stat = lstatSync(srcPath);
        if (stat.isSymbolicLink()) {
          throw createBlockError(`${srcPath}: symbolic links are not allowed in blocks/`, {
            file: srcPath,
            target: item.name,
            fix: 'Replace the symbolic link with a regular file or directory.',
          });
        }
        if (stat.isDirectory()) {
          mkdirSync(dstPath, { recursive: true });
          copyTree(srcPath, dstPath, false);
        } else if (stat.isFile()) {
          if (/\.php$/i.test(childName)) {
            throw createBlockError(`${srcPath}: PHP belongs in plugins/, outside blocks/`, {
              file: srcPath,
              target: item.name,
              fix: 'Move PHP files into plugins/, outside blocks/.',
            });
          }
          copyFileSync(srcPath, dstPath);
        } else {
          throw createBlockError(`${srcPath}: expected a regular file`, {
            file: srcPath,
            target: item.name,
            fix: 'Remove non-regular files from the block directory.',
          });
        }
      }
    };

    try {
      copyTree(item.dirPath, destDir, true);
      const manifestPath = join(destDir, 'block.json');
      writeFileSync(manifestPath, JSON.stringify(item.normalizedMetadata, null, 2) + '\n', 'utf8');
      staged.push({ slug: item.slug, name: item.name, dirPath: destDir, manifestPath });
    } catch (err) {
      rmSync(destDir, { recursive: true, force: true });
      throw err;
    }
  }

  return staged;
}

/** Pass the registry directly as parseDocument options. paths.blocks is already resolved. */
export function discoverBlocks(paths = {}) {
  const blocks = new Map();
  const handleOwners = new Map();

  function load(root, builtin) {
    if (!builtin && !lstatSync(root, { throwIfNoEntry: false })) return;
    const dirEntriesCache = new Map();
    const names = inspect(root, dirEntriesCache);
    if (!names) {
      throw createBlockError(root + ': expected a blocks directory', {
        file: root,
        fix: 'Point paths.blocks to a regular directory.',
      });
    }
    for (const slug of names) {
      const directory = join(root, slug);
      if (!dirEntriesCache.has(resolve(directory))) continue;
      if (!slugPattern.test(slug)) {
        throw createBlockError(directory + ': invalid block slug', {
          file: directory,
          fix: 'Rename the block folder to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.',
        });
      }
      const plugin = readBlock(directory, builtin, dirEntriesCache);
      const manifestFile = join(directory, 'block.json');
      if (blocks.has(plugin.name)) {
        const existing = blocks.get(plugin.name);
        const fix = 'Choose a unique "namespace/name" in block.json across bundled and project blocks.';
        throw createBlockError(
          `${directory}: duplicate block name ${plugin.name} (already registered in ${existing.directory}). ${fix}`,
          { file: manifestFile, target: plugin.name, field: 'name', fix },
        );
      }
      const handleBase = plugin.name.replace('/', '-');
      if (handleOwners.has(handleBase)) {
        const existing = handleOwners.get(handleBase);
        const fix = `Rename "${plugin.name}" so its flattened WordPress asset handle "${handleBase}" does not collide with "${existing.name}".`;
        throw createBlockError(
          `${manifestFile} (${plugin.name}): WordPress asset handle collision "${handleBase}" with "${existing.name}" (${existing.directory}) and "${plugin.name}" (${plugin.directory}). ${fix}`,
          { file: manifestFile, target: plugin.name, field: 'name', fix },
        );
      }
      blocks.set(plugin.name, plugin);
      handleOwners.set(handleBase, plugin);
    }
  }

  load(import.meta.dirname, true);
  if (paths.blocks) load(resolve(paths.blocks), false);
  return { blocks, directives: buildDirectives(blocks), fencedCode: 'gutendocs/code' };
}
