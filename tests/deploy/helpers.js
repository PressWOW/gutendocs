import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import { createBuildManifest } from '../../src/deploy/index.js';

const { Server: SshServer, utils: sshUtils } = ssh2;
const { STATUS_CODE, OPEN_MODE } = sshUtils.sftp;

/**
 * Create a disposable workspace root containing a `project/` directory and sibling space for external targets.
 *
 * @param {{ after: (fn: () => Promise<void> | void) => void }} t
 * @returns {Promise<{ root: string, projectRoot: string }>}
 */
export async function createTempWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gutendocs-deploy-test-'));
  const projectRoot = path.join(root, 'project');
  await fs.mkdir(projectRoot, { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, projectRoot };
}

/**
 * Write a gutendocs.json file into `projectRoot`.
 *
 * @param {string} projectRoot
 * @param {Record<string, unknown>} config
 */
export async function writeProjectConfig(projectRoot, config) {
  await fs.writeFile(
    path.join(projectRoot, 'gutendocs.json'),
    `${JSON.stringify({ version: 1, title: 'Test Docs', ...config }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Write a static output tree and corresponding `.gutendocs/build-manifest.json`.
 *
 * @param {string} projectRoot
 * @param {Record<string, string | Buffer>} files - Relative POSIX path -> contents
 * @param {object} [opts]
 * @param {string} [opts.outputRel='dist']
 * @param {boolean} [opts.preview=false]
 * @param {string} [opts.wordpressVersion='6.8.1']
 * @param {string[]} [opts.previewFilePaths=[]]
 * @returns {Promise<{ outputDir: string, manifest: any }>}
 */
export async function writeFixtureBuild(
  projectRoot,
  files,
  { outputRel = 'dist', preview = false, wordpressVersion = '6.8.1', previewFilePaths = [] } = {},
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

/**
 * Recursively list all files inside a directory as sorted relative POSIX paths.
 *
 * @param {string} dir
 * @param {string} [prefix='']
 * @returns {Promise<string[]>}
 */
export async function listFilesRecursive(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(path.join(dir, entry.name), rel)));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Format an OpenSSH hashed known_hosts hostname entry (`|1|<salt>|<hash>`).
 *
 * @param {string} hostEntry
 * @returns {string}
 */
export function hashKnownHostEntry(hostEntry) {
  const salt = crypto.randomBytes(20);
  const digest = crypto.createHmac('sha1', salt).update(hostEntry, 'utf8').digest();
  return `|1|${salt.toString('base64')}|${digest.toString('base64')}`;
}

/**
 * Create a disposable executable fake-ssh wrapper script for real rsync protocol testing.
 * Records all SSH arguments to `logFile`, validates or simulates host failures, and executes
 * `rsync --server ...` locally with `HOME=fakeHomeDir`.
 *
 * @param {object} params
 * @param {string} params.binDir
 * @param {string} params.fakeHomeDir
 * @param {string} params.logFile
 * @param {boolean} [params.failHostKey=false]
 * @param {number} [params.delayMs=0]
 * @param {number} [params.delayOnCall=0]
 * @param {string | null} [params.signalFile=null]
 * @returns {Promise<string>} Path to executable script
 */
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
  // Parse ssh options until we reach host and remote command (rsync --server ...)
  let i = 0;
  const optsWithVal = new Set(['-o', '-p', '-l', '-F', '-i']);
  while (i < args.length) {
    if (optsWithVal.has(args[i])) {
      i += 2;
      continue;
    }
    if (args[i].startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }
  const host = args[i];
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
  if (signalFile) {
    fs.writeFileSync(signalFile, String(callCount), 'utf8');
  }
  setTimeout(run, delayMs);
} else {
  run();
}
`;

  await fs.writeFile(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

/**
 * Start an in-process ssh2 SFTP server backed by a real disposable local directory.
 * Generates ephemeral ed25519 keys in memory (never writes .key/.pem files into the repo).
 *
 * @param {object} params
 * @param {string} params.homeDir - Local directory mapped to remote `.` (user home)
 * @param {string} [params.username='deploy']
 * @param {boolean} [params.strictV3Rename=false] - When true, RENAME fails with FAILURE if target already exists
 * @param {number} [params.writeDelayMs=0]
 * @param {(dstPath: string) => void} [params.onRename] - Optional callback invoked after each successful rename
 * @returns {Promise<{
 *   port: number,
 *   host: string,
 *   username: string,
 *   hostPublicKeyLine: string,
 *   clientPrivateKey: string,
 *   stats: { maxConcurrentWrites: number, renameCalls: number, tempUploadsSeen: string[] },
 *   close: () => Promise<void>
 * }>}
 */
function generateValidEd25519KeyPair() {
  // Work around upstream ssh2 1/256 ed25519 leading-zero key encoding bug.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const keys = sshUtils.generateKeyPairSync('ed25519');
    const parsed = sshUtils.parseKey(keys.public);
    if (parsed && !(parsed instanceof Error) && typeof parsed.getPublicSSH === 'function') {
      return { keys, parsed };
    }
  }
  throw new Error('Failed to generate a valid ed25519 keypair via ssh2');
}

export async function startInProcessSftpServer({
  homeDir,
  username = 'deploy',
  strictV3Rename = false,
  writeDelayMs = 0,
  onRename,
}) {
  await fs.mkdir(homeDir, { recursive: true });
  const realHome = await fs.realpath(homeDir);

  const { keys: hostKeys, parsed: parsedHostPub } = generateValidEd25519KeyPair();
  const { keys: clientKeys, parsed: parsedClientPub } = generateValidEd25519KeyPair();
  const clientPubBytes = parsedClientPub.getPublicSSH();
  const hostPublicKeyLine = `${parsedHostPub.type} ${parsedHostPub.getPublicSSH().toString('base64')}`;

  const stats = {
    maxConcurrentWrites: 0,
    renameCalls: 0,
    /** @type {string[]} */
    tempUploadsSeen: [],
  };

  let activeWrites = 0;
  /** @type {Set<any>} */
  const activeClients = new Set();

  /** @param {string} remotePath */
  const toLocalPath = (remotePath) => {
    if (remotePath === '.' || remotePath === '' || remotePath === '~') {
      return realHome;
    }
    if (remotePath.startsWith('/')) {
      return path.resolve(remotePath);
    }
    return path.resolve(realHome, remotePath);
  };

  /** @param {import('node:fs').Stats} st */
  const toSftpAttrs = (st) => ({
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  });

  const mapErrCode = (err) => {
    if (!err) return STATUS_CODE.OK;
    if (err.code === 'ENOENT') return STATUS_CODE.NO_SUCH_FILE;
    if (err.code === 'EACCES' || err.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
    return STATUS_CODE.FAILURE;
  };

  const server = new SshServer(
    {
      hostKeys: [hostKeys.private],
    },
    (client) => {
      activeClients.add(client);
      client.on('error', () => {
        // Expected when clients abort or reject host keys during handshake
      });
      client.on('close', () => {
        activeClients.delete(client);
      });
      client.on('authentication', (ctx) => {
        if (ctx.username !== username) {
          ctx.reject(['publickey']);
          return;
        }
        if (ctx.method === 'publickey') {
          const sameKey =
            ctx.key.data.length === clientPubBytes.length &&
            crypto.timingSafeEqual(ctx.key.data, clientPubBytes);
          if (!sameKey) {
            ctx.reject(['publickey']);
            return;
          }
          if (ctx.signature) {
            const verified = parsedClientPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo);
            if (verified === true) {
              ctx.accept();
              return;
            }
            ctx.reject(['publickey']);
            return;
          }
          ctx.accept();
          return;
        }
        ctx.reject(['publickey']);
      });

      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('sftp', (acceptSftp) => {
            const sftpStream = acceptSftp();
            /** @type {Map<string, { fh: import('node:fs/promises').FileHandle, localPath: string, isWrite: boolean }>} */
            const openHandles = new Map();
            let handleCounter = 1;

            sftpStream.on('REALPATH', (reqid, reqPath) => {
              const target = toLocalPath(reqPath);
              sftpStream.name(reqid, [
                {
                  filename: target,
                  longname: target,
                  attrs: { mode: 0o040755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 },
                },
              ]);
            });

            const handleStat = (useLstat) => async (reqid, reqPath) => {
              try {
                const target = toLocalPath(reqPath);
                const st = useLstat ? await fs.lstat(target) : await fs.stat(target);
                sftpStream.attrs(reqid, toSftpAttrs(st));
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            };

            sftpStream.on('LSTAT', handleStat(true));
            sftpStream.on('STAT', handleStat(false));

            sftpStream.on('MKDIR', async (reqid, reqPath, attrs) => {
              try {
                const target = toLocalPath(reqPath);
                await fs.mkdir(target, { mode: attrs?.mode || 0o755 });
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('OPEN', async (reqid, filename, flags, attrs) => {
              try {
                const localPath = toLocalPath(filename);
                const isWrite = Boolean(flags & OPEN_MODE.WRITE);
                let nodeFlags = 'r';
                if (isWrite && (flags & OPEN_MODE.CREAT) && (flags & OPEN_MODE.TRUNC)) {
                  nodeFlags = 'w';
                } else if (isWrite && (flags & OPEN_MODE.CREAT)) {
                  nodeFlags = 'w+';
                } else if (isWrite) {
                  nodeFlags = 'r+';
                }

                const fh = await fs.open(localPath, nodeFlags, attrs?.mode || 0o644);
                const idBuf = Buffer.alloc(4);
                idBuf.writeUInt32BE(handleCounter++, 0);
                const key = idBuf.toString('hex');
                openHandles.set(key, { fh, localPath, isWrite });

                if (isWrite) {
                  activeWrites += 1;
                  if (activeWrites > stats.maxConcurrentWrites) {
                    stats.maxConcurrentWrites = activeWrites;
                  }
                  if (path.basename(localPath).includes('.gutendocs-tmp-')) {
                    stats.tempUploadsSeen.push(path.basename(localPath));
                  }
                }

                sftpStream.handle(reqid, idBuf);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('WRITE', async (reqid, handle, offset, data) => {
              const entry = openHandles.get(handle.toString('hex'));
              if (!entry) {
                sftpStream.status(reqid, STATUS_CODE.FAILURE);
                return;
              }
              try {
                if (writeDelayMs > 0) {
                  await new Promise((r) => setTimeout(r, writeDelayMs));
                }
                await entry.fh.write(data, 0, data.length, offset);
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('CLOSE', async (reqid, handle) => {
              const key = handle.toString('hex');
              const entry = openHandles.get(key);
              if (!entry) {
                sftpStream.status(reqid, STATUS_CODE.FAILURE);
                return;
              }
              openHandles.delete(key);
              if (entry.isWrite) {
                activeWrites = Math.max(0, activeWrites - 1);
              }
              try {
                await entry.fh.close();
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('SETSTAT', async (reqid, reqPath, attrs) => {
              try {
                const localPath = toLocalPath(reqPath);
                if (attrs && typeof attrs.mode === 'number') {
                  await fs.chmod(localPath, attrs.mode & 0o777);
                }
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('REMOVE', async (reqid, reqPath) => {
              try {
                await fs.unlink(toLocalPath(reqPath));
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('RENAME', async (reqid, oldPath, newPath) => {
              stats.renameCalls += 1;
              try {
                const src = toLocalPath(oldPath);
                const dst = toLocalPath(newPath);
                // Strict SFTP v3 RENAME fails when target exists
                if (strictV3Rename) {
                  const exists = await fs.lstat(dst).then(() => true, () => false);
                  if (exists) {
                    sftpStream.status(reqid, STATUS_CODE.FAILURE);
                    return;
                  }
                }
                await fs.rename(src, dst);
                if (typeof onRename === 'function') {
                  onRename(dst);
                }
                sftpStream.status(reqid, STATUS_CODE.OK);
              } catch (err) {
                sftpStream.status(reqid, mapErrCode(err));
              }
            });

            sftpStream.on('EXTENDED', (reqid) => {
              sftpStream.status(reqid, STATUS_CODE.OP_UNSUPPORTED);
            });

            sftpStream.on('close', () => {
              for (const entry of openHandles.values()) {
                entry.fh.close().catch(() => {});
              }
              openHandles.clear();
            });
          });
        });
      });
    },
  );

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    host: '127.0.0.1',
    username,
    hostPublicKeyLine,
    clientPrivateKey: clientKeys.private,
    stats,
    async close() {
      for (const c of activeClients) {
        try {
          c.end();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
