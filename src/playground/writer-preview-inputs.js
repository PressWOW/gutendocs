// SPDX-License-Identifier: BUSL-1.1
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../config/index.js';
import { frontmatter } from '../content/metadata.js';
import { formatStatSignature, isIgnoredTempFileName, isStrictlyInsideDir } from './live-documents.js';

const inputs = ['docs', 'blocks', 'themes', 'plugins'];
const unstable = () => Object.assign(new Error('Saved files changed during capture. Retry preview.'), {
  code: 'INPUT_CHANGED',
});

async function readFile(file, signature, markdown, signal) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || formatStatSignature(stat) !== signature) throw unstable();
    const hash = createHash('sha256');
    const header = [];
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      hash.update(chunk);
      if (markdown) header.push(chunk);
    }
    if (formatStatSignature(await handle.stat({ bigint: true })) !== signature) throw unstable();
    const draft = markdown && frontmatter(Buffer.concat(header).toString('utf8'), file, {
      collectDiagnostics: true,
    }).metadata.status === 'draft';
    return { signature, hash: hash.digest('hex'), draft };
  } finally {
    await handle.close();
  }
}

// The gateway reuses hashes only across identical GD-29 file signatures. Capture
// and verification in the build child deliberately use independent inventories.
export async function scanPreviewInputs(config, wordpressVersion, { previous, signal } = {}) {
  const root = config.projectRoot;
  const entries = new Map();
  const drafts = new Set();
  async function visit(file, optional = false) {
    signal?.throwIfAborted();
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (entries.has(rel)) return;
    if (!isStrictlyInsideDir(root, file)) throw new Error('Invalid preview input path.');
    const stat = await fs.lstat(file, { bigint: true }).catch((err) => {
      if (optional && err.code === 'ENOENT') return null;
      throw err;
    });
    if (!stat) return;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) ||
        await fs.realpath(file) !== file) {
      throw new Error(`Unsafe preview input "${rel}". Use regular files and directories.`);
    }
    if (stat.isDirectory()) {
      entries.set(rel, { directory: true });
      for (const name of (await fs.readdir(file)).sort()) {
        if (!isIgnoredTempFileName(name)) await visit(path.join(file, name));
      }
      return;
    }
    const signature = formatStatSignature(stat);
    const cached = previous?.entries.get(rel);
    const markdown = file.endsWith('.md') && isStrictlyInsideDir(config.paths.docs, file);
    const entry = cached?.signature === signature ? cached : await readFile(file, signature, markdown, signal);
    if (entry.draft) drafts.add(path.relative(config.paths.docs, file).split(path.sep).join('/').slice(0, -3));
    entries.set(rel, entry);
  }
  await visit(config.configPath);
  for (const key of inputs) {
    if (path.resolve(root, config.relativePaths[key]) !== config.paths[key]) {
      throw new Error(`Use a real directory for paths.${key} when previewing.`);
    }
    await visit(config.paths[key], true);
  }
  const digest = createHash('sha256').update(JSON.stringify(wordpressVersion));
  for (const name of [...entries.keys()].sort()) {
    digest.update(JSON.stringify([name, entries.get(name).hash ?? 'directory']));
  }
  return { digest: digest.digest('hex'), entries, drafts };
}

export async function capturePreviewInputs({ projectRoot, workRoot, wordpressVersion, signal }) {
  const source = loadConfig(projectRoot);
  const replica = path.join(workRoot, 'project');
  if (await fs.realpath(workRoot) !== workRoot || source.projectRoot === workRoot ||
      isStrictlyInsideDir(source.projectRoot, workRoot) || isStrictlyInsideDir(workRoot, source.projectRoot)) {
    throw new Error('Preview workspace overlaps project.');
  }
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    await fs.mkdir(replica, { mode: 0o700 });
    try {
      const before = await scanPreviewInputs(source, wordpressVersion, { signal });
      for (const [rel, entry] of before.entries) {
        signal?.throwIfAborted();
        const dest = path.join(replica, rel);
        await fs.mkdir(entry.directory ? dest : path.dirname(dest), { recursive: true, mode: 0o700 });
        if (entry.directory) continue;
        const src = path.join(source.projectRoot, rel);
        if (await fs.realpath(src) !== src) throw unstable();
        await fs.copyFile(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
      const config = loadConfig(replica);
      if (config.projectRoot !== replica ||
          Object.values(config.paths).some((dir) => !isStrictlyInsideDir(replica, dir))) {
        throw new Error('Preview configuration escapes its private root.');
      }
      const frozen = await scanPreviewInputs(config, wordpressVersion, { signal });
      const after = await scanPreviewInputs(source, wordpressVersion, { previous: before, signal });
      if (before.digest !== frozen.digest || after.digest !== frozen.digest) throw unstable();
      config.wordpress = wordpressVersion;
      return { config, digest: frozen.digest };
    } catch (err) {
      if (attempt >= 2 || !['INPUT_CHANGED', 'ENOENT'].includes(err.code)) throw err;
      await fs.rm(replica, { recursive: true, force: true });
      await delay(100, undefined, { signal });
    }
  }
}
