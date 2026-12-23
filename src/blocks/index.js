import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDirectiveRegistry } from '../content/index.js';
export { buildPostContent } from './render.js';

const assets = { editorScript: 'editor.js', style: 'style.css', viewScript: 'view.js' };
const types = new Set(['string', 'boolean', 'object', 'array', 'integer', 'number', 'null']);
const sidecarKeys = new Set(['version', 'directive', 'aliases', 'aliasAttribute', 'required', 'render']);
const renderKeys = new Set(['tag', 'className', 'text', 'data']);
const renderTextKeys = new Set(['tag', 'attribute']);
const renderTags = new Set(['div', 'aside', 'section', 'article', 'blockquote']);
const renderTextTags = new Set(['strong', 'span', 'em', 'small', 'p', 'h2', 'h3', 'h4', 'h5', 'h6']);
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const classTokenPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const dataSuffixPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const reservedDataPrefixPattern = /^(?:gd|gutendocs|wp|pagefind)(?:-|$)/;
const compiledSidecars = new WeakMap();

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value) => typeof value === 'string' && !!value.trim();

function formatValue(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return JSON.stringify(value);
}

function sidecarError(file, blockName, field, detail, fix) {
  return new Error(`${file} (${blockName}): invalid "${field}" - ${detail}. ${fix}`);
}

function assertObjectKeys(obj, allowedKeys, fail, { prefix = '', label, allowedHint, nullHint }) {
  for (const key of Object.keys(obj)) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (!allowedKeys.has(key)) throw fail(field, `unknown ${label} key "${key}"`, allowedHint);
    if (obj[key] === null) {
      throw fail(
        field,
        'explicit null is not allowed in configuration',
        nullHint ? nullHint(field) : `Omit "${field}" or provide a valid value.`,
      );
    }
  }
}

function toAutoDataSuffix(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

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
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'null':
      return value === null;
    default:
      return !schema.type || typeof value === schema.type;
  }
}

function validateRenderConfig({ name, schemas, mapping, fail }) {
  const explicitRender = Object.hasOwn(mapping, 'render');
  const rawRender = explicitRender ? mapping.render : {};
  if (explicitRender) {
    if (!object(rawRender)) {
      throw fail(
        'render',
        'expected a JSON object',
        'Set "render" to an object with optional keys: tag, className, text, data.',
      );
    }
    assertObjectKeys(rawRender, renderKeys, fail, {
      prefix: 'render',
      label: 'render',
      allowedHint: 'Allowed keys inside "render": tag, className, text, data.',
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
        'Omit "render.className" or provide at least one token matching ^[A-Za-z_][A-Za-z0-9_-]*$.',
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
        throw fail('render.className', detail, `Remove the duplicate "${token}" token from "render.className".`);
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
        'Set "render.text" to { "tag": "...", "attribute": "..." }.',
      );
    }
    assertObjectKeys(rawText, renderTextKeys, fail, {
      prefix: 'render.text',
      label: 'render.text',
      allowedHint: 'Allowed keys inside "render.text": tag, attribute.',
      nullHint: (field) => `Provide a valid string for "${field}".`,
    });
    if (!Object.hasOwn(rawText, 'tag')) {
      throw fail(
        'render.text.tag',
        'missing required key "tag"',
        'Set "render.text.tag" to one of: strong, span, em, small, p, h2, h3, h4, h5, h6.',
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
        'Set "render.text.attribute" to the exact name of a declared string attribute in block.json.',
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
        'Set "type": "string" on that attribute in block.json or map it via "render.data" instead.',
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
        'Set "render.data" to an object like { "level": "tone" } or omit it.',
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
            ? `attribute "${attrName}" is already mapped to render.text`
            : `attribute "${attrName}" is mapped more than once in render.data`;
        throw fail(
          field,
          detail,
          'Assign each declared attribute to at most one destination across render.text and render.data.',
        );
      }
      consumedAttrs.add(attrName);
      usedSuffixes.set(suffix, attrName);
      data.push({ attr: attrName, suffix });
    }
  }

  for (const attrName of Object.keys(schemas)) {
    if (consumedAttrs.has(attrName)) continue;
    const field = `attributes.${attrName}`;
    const suffix = toAutoDataSuffix(attrName);
    if (!dataSuffixPattern.test(suffix)) {
      throw fail(
        field,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" is invalid`,
        `Map "${attrName}" explicitly in "render.data" to a valid lowercase kebab-case suffix matching ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$.`,
      );
    }
    if (reservedDataPrefixPattern.test(suffix)) {
      throw fail(
        field,
        `automatic data-* suffix "${suffix}" for attribute "${attrName}" uses a reserved prefix`,
        `Map "${attrName}" explicitly in "render.data" to a suffix that does not start with gd, gutendocs, wp, or pagefind.`,
      );
    }
    if (usedSuffixes.has(suffix)) {
      const existing = usedSuffixes.get(suffix);
      throw fail(
        field,
        `automatic data-* attribute "data-${suffix}" collides with attribute "${existing}"`,
        `Map "${attrName}" or "${existing}" explicitly in "render.data" to distinct suffixes.`,
      );
    }
    consumedAttrs.add(attrName);
    usedSuffixes.set(suffix, attrName);
    data.push({ attr: attrName, suffix });
  }

  return { explicitRender, tag, classAttr: classes.join(' '), text, data };
}

function compileSidecar({ directory, name, builtin, metadata, mapping }) {
  const dir = typeof directory === 'string' && directory ? directory : '<block>';
  const file = join(dir, 'gutendocs.json');
  const schemas = metadata?.attributes ?? {};
  const fail = (field, detail, fix) => sidecarError(file, name, field, detail, fix);

  if (!object(mapping)) {
    throw fail('gutendocs.json', 'expected a JSON object', 'Provide a JSON object with "version": 1 and "directive".');
  }
  assertObjectKeys(mapping, sidecarKeys, fail, {
    label: 'gutendocs.json',
    allowedHint: 'Allowed keys: version, directive, aliases, aliasAttribute, required, render.',
  });

  if (mapping.version !== 1) throw fail('version', 'expected version 1', 'Set "version": 1.');

  if (!Object.hasOwn(mapping, 'directive')) {
    throw fail(
      'directive',
      'missing required key "directive"',
      'Set "directive" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.',
    );
  }
  if (typeof mapping.directive !== 'string' || !slugPattern.test(mapping.directive)) {
    throw fail(
      'directive',
      `invalid directive slug ${JSON.stringify(mapping.directive)}`,
      'Set "directive" to a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$.',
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
      throw fail(
        `attributes.${attrKey}`,
        `attribute "${attrKey}" declares "source", but mapped directives require comment attributes`,
        'Remove "source" from block.json attributes or remove gutendocs.json for a markup-only block.',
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
        'Set "aliasAttribute" to a declared attribute in block.json that accepts every directive slug.',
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
      ? validateRenderConfig({ name, schemas, mapping, fail })
      : null;

  const blockFile = join(dir, 'block.json');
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
      (Object.hasOwn(schema, 'default') && !accepts(schema, schema.default))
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
  const mapping = lstatSync(sidecar, { throwIfNoEntry: false }) ? readJSON(sidecar) : null;
  const compiled = mapping ? compileSidecar({ directory, name, builtin, metadata, mapping }) : null;
  const plugin = {
    name,
    directory,
    builtin,
    metadata,
    files,
    mapping,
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
    const { name, directory, builtin = false, metadata, mapping } = plugin;
    if (!mapping) continue;
    const compiled =
      compiledSidecars.get(plugin) ?? compileSidecar({ directory, name, builtin, metadata, mapping });
    const { file, directive, aliasAttribute, slugs, validate } = compiled;
    for (const slug of slugs) {
      if (slugOwners.has(slug)) {
        const field = slug === directive && slugOwners.get(slug) !== name ? 'directive' : 'aliases';
        throw sidecarError(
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
