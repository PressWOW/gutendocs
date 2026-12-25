import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBuildManifest } from '../../src/deploy/index.js';

export async function createTempWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gutendocs-deploy-test-'));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, projectRoot };
}

export async function writeProjectConfig(projectRoot, config) {
  await fs.writeFile(
    path.join(projectRoot, 'gutendocs.json'),
    `${JSON.stringify({ version: 1, title: 'Test Docs', ...config }, null, 2)}\n`,
    'utf8',
  );
}

export async function writeFixtureBuild(
  projectRoot,
  files,
  { outputRel = 'dist', preview = false, wordpressVersion = '6.8.1', previewFilePaths = [], inputInventory } = {},
) {
  const outputDir = path.join(projectRoot, ...outputRel.split('/'));
  await fs.rm(outputDir, { recursive: true, force: true });
  await fs.mkdir(outputDir, { recursive: true });

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(outputDir, ...relPath.split('/'));
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  const manifest = await createBuildManifest({
    projectRoot,
    outputDir,
    preview,
    wordpressVersion,
    inputInventory,
  });

  if (previewFilePaths.length > 0) {
    const previewSet = new Set(previewFilePaths);
    manifest.files = manifest.files.map((entry) => ({
      ...entry,
      preview: previewSet.has(entry.path),
    }));
    await fs.writeFile(
      path.join(projectRoot, '.gutendocs', 'build-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
  }

  return { outputDir, manifest };
}

export async function listFilesRecursive(dir, prefix = '') {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}

export async function createFakeSshWrapper({
  binDir,
  fakeHomeDir,
  logFile,
  failHostKey = false,
  delayMs = 0,
  delayOnCall = 0,
  signalFile = null,
}) {
  await fs.mkdir(binDir, { recursive: true });
  await fs.mkdir(fakeHomeDir, { recursive: true });
  const scriptPath = path.join(binDir, 'fake-ssh.mjs');

  const script = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
process.on('SIGTERM', () => process.exit(143));

if (${JSON.stringify(failHostKey)}) {
  process.stderr.write('Host key verification failed.\\n');
  process.exit(255);
}

const delayMs = ${Number(delayMs)};
const delayOnCall = ${Number(delayOnCall)};
const signalFile = ${JSON.stringify(signalFile)};
const callCount = fs.readFileSync(${JSON.stringify(logFile)}, 'utf8').trim().split('\\n').length;
const shouldDelay = delayMs > 0 && (delayOnCall === 0 || callCount === delayOnCall);

const run = () => {
  let i = 0;
  const optsWithVal = new Set(['-o', '-p', '-l', '-F', '-i']);
  while (i < args.length) {
    if (optsWithVal.has(args[i])) { i += 2; continue; }
    if (args[i].startsWith('-')) { i += 1; continue; }
    break;
  }
  const remoteCmd = args.slice(i + 1).join(' ');
  const child = spawn('/bin/sh', ['-c', remoteCmd], {
    stdio: 'inherit',
    env: { ...process.env, HOME: ${JSON.stringify(fakeHomeDir)} },
  });
  child.on('exit', (code, sig) => {
    if (sig) process.kill(process.pid, sig);
    process.exit(code ?? 1);
  });
};

if (shouldDelay) {
  if (signalFile) fs.writeFileSync(signalFile, String(callCount), 'utf8');
  setTimeout(run, delayMs);
} else {
  run();
}
`;

  await fs.writeFile(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}
