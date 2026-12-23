import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ssh2 from 'ssh2';
import { renderRedirectStub } from '../../src/build/redirects.js';
import {
  BUILTIN_ADAPTERS,
  DeployError,
  assertValidAdapterContract,
  createBuildManifest,
  deploy,
  generateHtaccess,
  generateRedirectsFile,
  getAdapterRedirectCapabilities,
  getDeployStatePath,
  hashFileSha256,
  readDeployState,
  resolveDeployTarget,
  verifyBuildManifest,
} from '../../src/deploy/index.js';
import {
  createFakeSshWrapper,
  createTempWorkspace,
  listFilesRecursive,
  writeProjectConfig,
} from './helpers.js';

const { Server: SshServer, utils: sshUtils } = ssh2;
const { STATUS_CODE, OPEN_MODE } = sshUtils.sftp;

/**
 * Write a static output tree with generated redirect stubs and a valid `.gutendocs/build-manifest.json`.
 *
 * @param {string} projectRoot
 * @param {Record<string, string>} pages - Relative POSIX file path -> content
 * @param {object} [opts]
 * @param {Array<{ from: string, to: string, status?: number }>} [opts.redirects=[]]
 * @param {string | null} [opts.siteUrl=null]
 * @param {string} [opts.outputRel='dist']
 */
async function writeRedirectBuild(
  projectRoot,
  pages,
  { redirects = [], siteUrl = null, outputRel = 'dist' } = {},
) {
  const outputDir = path.join(projectRoot, ...outputRel.split('/'));
  await fs.rm(outputDir, { recursive: true, force: true });
  await fs.mkdir(outputDir, { recursive: true });

  for (const [relPath, content] of Object.entries(pages)) {
    const fullPath = path.join(outputDir, ...relPath.split('/'));
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
  }

  for (const { from, to } of redirects) {
    const stubRel = from === '/' ? 'index.html' : `${from.slice(1)}index.html`;
    const fullPath = path.join(outputDir, ...stubRel.split('/'));
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, renderRedirectStub({ from, to }, siteUrl), 'utf8');
  }

  const manifest = await createBuildManifest({
    projectRoot,
    outputDir,
    wordpressVersion: '6.8.1',
    preview: false,
    redirects: redirects.length > 0 ? redirects.map((r) => ({ from: r.from, to: r.to, status: 301 })) : undefined,
    redirectSiteUrl: redirects.length > 0 ? siteUrl : undefined,
  });

  return { outputDir, manifest };
}

/**
 * Start an in-process ssh2 SFTP server that supports READ (needed for remote SHA-256 preflight)
 * in addition to LSTAT, STAT, REALPATH, MKDIR, OPEN, WRITE, CLOSE, SETSTAT, REMOVE, RENAME.
 *
 * @param {{ homeDir: string, username?: string }} params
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

async function startReadableSftpServer({ homeDir, username = 'deploy' }) {
  await fs.mkdir(homeDir, { recursive: true });
  const realHome = await fs.realpath(homeDir);

  const { keys: hostKeys, parsed: parsedHostPub } = generateValidEd25519KeyPair();
  const { keys: clientKeys, parsed: parsedClientPub } = generateValidEd25519KeyPair();
  const clientPubBytes = parsedClientPub.getPublicSSH();
  const hostPublicKeyLine = `${parsedHostPub.type} ${parsedHostPub.getPublicSSH().toString('base64')}`;

  /** @type {Set<any>} */
  const activeClients = new Set();

  const toLocalPath = (remotePath) => {
    if (remotePath === '.' || remotePath === '' || remotePath === '~') {
      return realHome;
    }
    if (remotePath.startsWith('/')) {
      return path.resolve(remotePath);
    }
    return path.resolve(realHome, remotePath);
  };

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

  const server = new SshServer({ hostKeys: [hostKeys.private] }, (client) => {
    activeClients.add(client);
    client.on('error', () => {});
    client.on('close', () => activeClients.delete(client));

    client.on('authentication', (ctx) => {
      if (ctx.username !== username || ctx.method !== 'publickey') {
        ctx.reject(['publickey']);
        return;
      }
      const sameKey =
        ctx.key.data.length === clientPubBytes.length &&
        crypto.timingSafeEqual(ctx.key.data, clientPubBytes);
      if (!sameKey) {
        ctx.reject(['publickey']);
        return;
      }
      if (ctx.signature) {
        if (parsedClientPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
          ctx.accept();
          return;
        }
        ctx.reject(['publickey']);
        return;
      }
      ctx.accept();
    });

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftpStream = acceptSftp();
          /** @type {Map<string, { fh: import('node:fs/promises').FileHandle }>} */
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
              await fs.mkdir(toLocalPath(reqPath), { mode: attrs?.mode || 0o755 });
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
              openHandles.set(idBuf.toString('hex'), { fh });
              sftpStream.handle(reqid, idBuf);
            } catch (err) {
              sftpStream.status(reqid, mapErrCode(err));
            }
          });

          sftpStream.on('READ', async (reqid, handle, offset, length) => {
            const entry = openHandles.get(handle.toString('hex'));
            if (!entry) {
              sftpStream.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            try {
              const buf = Buffer.alloc(length);
              const { bytesRead } = await entry.fh.read(buf, 0, length, offset);
              if (bytesRead === 0) {
                sftpStream.status(reqid, STATUS_CODE.EOF);
              } else {
                sftpStream.data(reqid, buf.subarray(0, bytesRead));
              }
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
            try {
              await entry.fh.close();
              sftpStream.status(reqid, STATUS_CODE.OK);
            } catch (err) {
              sftpStream.status(reqid, mapErrCode(err));
            }
          });

          sftpStream.on('SETSTAT', async (reqid, reqPath, attrs) => {
            try {
              if (attrs && typeof attrs.mode === 'number') {
                await fs.chmod(toLocalPath(reqPath), attrs.mode & 0o777);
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
            try {
              await fs.rename(toLocalPath(oldPath), toLocalPath(newPath));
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
  });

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

test('capabilities.redirects contract validation, built-in declarations, legacy custom adapter, and custom default', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);

  // Built-in adapters declare all three formats and default to html
  for (const name of ['folder', 'rsync', 'sftp']) {
    const caps = getAdapterRedirectCapabilities(BUILTIN_ADAPTERS[name]);
    assert.deepEqual(caps, { formats: ['html', 'htaccess', '_redirects'], default: 'html' });
  }

  // Invalid capabilities.redirects shapes fail contract check
  const invalidCapabilities = [
    { capabilities: 'nope' },
    { capabilities: { redirects: [] } },
    { capabilities: { redirects: { formats: [], default: 'html' } } },
    { capabilities: { redirects: { formats: ['htaccess'], default: 'htaccess' } } }, // missing html
    { capabilities: { redirects: { formats: ['html', 'html'], default: 'html' } } }, // duplicate
    { capabilities: { redirects: { formats: ['html', 'nginx'], default: 'html' } } }, // unknown format
    { capabilities: { redirects: { formats: ['html'], default: 'htaccess' } } }, // default not in formats
    { capabilities: { redirects: { formats: ['html'], default: 'html', extra: true } } }, // extra key
  ];
  for (const bad of invalidCapabilities) {
    assert.throws(
      () =>
        assertValidAdapterContract(
          { version: 1, validate() {}, async deploy() {}, ...bad },
          { slug: 'bad-cap', sourcePath: 'test' },
        ),
      (err) => err instanceof DeployError && err.code === 'INVALID_PLUGIN_CONTRACT',
    );
  }

  // Legacy custom adapter omitting capabilities defaults to HTML-only
  const legacyDir = path.join(projectRoot, 'deploy-plugins', 'legacy-host');
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(
    path.join(legacyDir, 'index.mjs'),
    `export default { version: 1, validate() {}, async deploy() {} };\n`,
    'utf8',
  );

  // Custom adapter declaring _redirects as default (e.g. future Cloudflare/Netlify plugin)
  const cloudCapturePath = path.join(root, 'cloud-capture.json');
  const cloudDir = path.join(projectRoot, 'deploy-plugins', 'edge-host');
  await fs.mkdir(cloudDir, { recursive: true });
  await fs.writeFile(
    path.join(cloudDir, 'index.mjs'),
    `import fs from 'node:fs/promises';
import path from 'node:path';
export default {
  version: 1,
  capabilities: { redirects: { formats: ['html', '_redirects'], default: '_redirects' } },
  validate() {},
  async deploy(ctx) {
    const rulesFile = ctx.files.find((f) => f.path === '_redirects');
    const rulesContent = rulesFile ? await fs.readFile(path.join(ctx.root, '_redirects'), 'utf8') : null;
    await fs.writeFile(${JSON.stringify(cloudCapturePath)}, JSON.stringify({
      contextKeys: Object.keys(ctx).sort(),
      filePaths: ctx.files.map((f) => f.path),
      rulesContent,
      deleteOpt: ctx.options.delete,
    }));
  },
};
`,
    'utf8',
  );

  await writeProjectConfig(projectRoot, {
    deploy: {
      'legacy-auto': { plugin: 'legacy-host', options: {} },
      'legacy-htaccess': { plugin: 'legacy-host', redirects: 'htaccess', options: {} },
      'legacy-redirects': { plugin: 'legacy-host', redirects: '_redirects', options: {} },
      'edge-auto': { plugin: 'edge-host', options: {} },
      'edge-htaccess': { plugin: 'edge-host', redirects: 'htaccess', options: {} },
      'bad-mode': { plugin: 'folder', redirects: 'nginx', options: { path: path.join(root, 'out') } },
    },
  });

  // Legacy adapter resolves auto -> html and rejects explicit native formats BEFORE build
  const resolvedLegacy = await resolveDeployTarget({ projectRoot, target: 'legacy-auto' });
  assert.equal(resolvedLegacy.resolvedRedirectFormat, 'html');

  let buildCalls = 0;
  const countingBuild = async () => {
    buildCalls += 1;
  };
  for (const target of ['legacy-htaccess', 'legacy-redirects', 'edge-htaccess']) {
    await assert.rejects(
      () => deploy({ projectRoot, target, build: countingBuild }),
      (err) => err instanceof DeployError && err.code === 'UNSUPPORTED_REDIRECT_FORMAT' && err.stage === 'validate',
    );
  }
  await assert.rejects(
    () => deploy({ projectRoot, target: 'bad-mode', build: countingBuild }),
    (err) => err instanceof DeployError && err.code === 'INVALID_TARGET' && err.stage === 'config',
  );
  assert.equal(buildCalls, 0);

  // Custom adapter declaring default: '_redirects' receives staged _redirects under auto while keeping v1 context exact
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }] },
  );

  const edgeRes = await deploy({ projectRoot, target: 'edge-auto', skipBuild: true });
  assert.equal(edgeRes.redirectFormat, '_redirects');
  assert.equal(edgeRes.nativeRedirectFile, '_redirects');
  const captured = JSON.parse(await fs.readFile(cloudCapturePath, 'utf8'));
  assert.deepEqual(captured.contextKeys, ['dryRun', 'files', 'log', 'options', 'root', 'signal']);
  assert.deepEqual(captured.filePaths, ['_redirects', 'index.html', 'new/index.html', 'old/index.html']);
  assert.equal(captured.rulesContent, '/old/ /new/ 301\n');

  // Switching custom adapter to html fails closed when stale _redirects would survive without --delete
  await writeProjectConfig(projectRoot, {
    deploy: {
      'edge-auto': { plugin: 'edge-host', redirects: 'html', options: {} },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'edge-auto', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'STALE_NATIVE_REDIRECTS',
  );
  // Succeeds with explicit --delete and retires managedRedirectFiles
  await deploy({ projectRoot, target: 'edge-auto', skipBuild: true, delete: true });
  const stateAfter = await readDeployState({
    projectRoot,
    target: 'edge-auto',
    plugin: 'edge-host',
    destinationKey: edgeRes.destinationKey,
  });
  assert.deepEqual(stateAfter.state?.managedRedirectFiles, []);
});

test('generateHtaccess and generateRedirectsFile format exact rules, escape regex chars, apply siteUrl prefix once, and never use RewriteEngine', () => {
  const redirects = [
    { from: '/guides/setup/', to: '/guides/install/' },
    { from: '/', to: '/home/' },
    { from: '/legacy/', to: '/' },
  ];

  // Without siteUrl
  const htNoPrefix = generateHtaccess(redirects, null);
  assert.ok(!/RewriteEngine|RewriteRule/i.test(htNoPrefix));
  assert.equal(
    htNoPrefix,
    [
      'RedirectMatch 301 "^/$" "/home/"',
      'RedirectMatch 301 "^/guides/setup/?$" "/guides/install/"',
      'RedirectMatch 301 "^/legacy/?$" "/"',
    ].join('\n') + '\n',
  );

  const redirNoPrefix = generateRedirectsFile(redirects, null);
  assert.equal(
    redirNoPrefix,
    [
      '/ /home/ 301',
      '/guides/setup/ /guides/install/ 301',
      '/legacy/ / 301',
    ].join('\n') + '\n',
  );

  // With siteUrl subpath containing regex metacharacters (dot in v1.1)
  const htSubpath = generateHtaccess(redirects, 'https://example.org/docs/v1.1/');
  assert.equal(
    htSubpath,
    [
      'RedirectMatch 301 "^/docs/v1\\.1/?$" "/docs/v1.1/home/"',
      'RedirectMatch 301 "^/docs/v1\\.1/guides/setup/?$" "/docs/v1.1/guides/install/"',
      'RedirectMatch 301 "^/docs/v1\\.1/legacy/?$" "/docs/v1.1/"',
    ].join('\n') + '\n',
  );

  const redirSubpath = generateRedirectsFile(redirects, 'https://example.org/docs/v1.1/');
  assert.equal(
    redirSubpath,
    [
      '/docs/v1.1/ /docs/v1.1/home/ 301',
      '/docs/v1.1/guides/setup/ /docs/v1.1/guides/install/ 301',
      '/docs/v1.1/legacy/ /docs/v1.1/ 301',
    ].join('\n') + '\n',
  );
});

test('auto defaults to html with identical base output across folder, rsync, and sftp (never infers server from SSH)', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const folderDest = path.join(root, 'dest-folder');
  const rsyncHome = path.join(root, 'rsync-home');
  const rsyncDest = path.join(rsyncHome, 'public_html', 'docs');
  await fs.mkdir(rsyncDest, { recursive: true });
  const fakeSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin'),
    fakeHomeDir: rsyncHome,
    logFile: path.join(root, 'ssh.log'),
  });

  const sftpHome = path.join(root, 'sftp-home');
  const sftpServer = await startReadableSftpServer({ homeDir: sftpHome, username: 'docs' });
  t.after(() => sftpServer.close());
  const knownHosts = path.join(root, 'known_hosts');
  await fs.writeFile(knownHosts, `[127.0.0.1]:${sftpServer.port} ${sftpServer.hostPublicKeyLine}\n`, 'utf8');

  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      local: { plugin: 'folder', options: { path: folderDest } },
      ssh: { plugin: 'rsync', options: { host: 'hetzner', path: '~/public_html/docs' } },
      sftp: {
        plugin: 'sftp',
        options: { host: '127.0.0.1', port: sftpServer.port, user: 'docs', path: '~/public_html/docs' },
      },
    },
  });

  await writeRedirectBuild(
    projectRoot,
    {
      'index.html': '<h1>Home</h1>',
      'guides/install/index.html': '<h1>Install</h1>',
    },
    {
      redirects: [{ from: '/guides/setup/', to: '/guides/install/' }],
      siteUrl: 'https://example.org/manual/',
    },
  );

  const env = {
    ...process.env,
    GUTENDOCS_SSH_BIN: fakeSsh,
    GUTENDOCS_SSH_KNOWN_HOSTS: knownHosts,
    GUTENDOCS_SSH_PRIVATE_KEY: sftpServer.clientPrivateKey,
  };

  const r1 = await deploy({ projectRoot, target: 'local', skipBuild: true, env });
  const r2 = await deploy({ projectRoot, target: 'ssh', skipBuild: true, env });
  const r3 = await deploy({ projectRoot, target: 'sftp', skipBuild: true, env });

  assert.equal(r1.redirectFormat, 'html');
  assert.equal(r2.redirectFormat, 'html');
  assert.equal(r3.redirectFormat, 'html');
  assert.equal(r1.nativeRedirectFile, null);
  assert.equal(r2.nativeRedirectFile, null);
  assert.equal(r3.nativeRedirectFile, null);

  const sftpDest = path.join(sftpHome, 'public_html', 'docs');
  const expectedFiles = ['guides/install/index.html', 'guides/setup/index.html', 'index.html'];
  assert.deepEqual(await listFilesRecursive(folderDest), expectedFiles);
  assert.deepEqual(await listFilesRecursive(rsyncDest), expectedFiles);
  assert.deepEqual(await listFilesRecursive(sftpDest), expectedFiles);

  // Byte-for-byte identical output across all three transports
  for (const rel of expectedFiles) {
    const h1 = await hashFileSha256(path.join(folderDest, ...rel.split('/')));
    const h2 = await hashFileSha256(path.join(rsyncDest, ...rel.split('/')));
    const h3 = await hashFileSha256(path.join(sftpDest, ...rel.split('/')));
    assert.equal(h1, h2);
    assert.equal(h2, h3);
  }
});

test('temp staging leaves paths.output and build-manifest.json untouched, cleans up on failure/abort, and dry-run includes native rules', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const apacheDest = path.join(root, 'apache-site');
  const netlifyDest = path.join(root, 'netlify-site');

  // Plugin that records staged root and then fails to prove staging cleanup
  let seenTempRoot = null;
  const failPluginDir = path.join(projectRoot, 'deploy-plugins', 'fail-after-stage');
  await fs.mkdir(failPluginDir, { recursive: true });
  await fs.writeFile(
    path.join(failPluginDir, 'index.mjs'),
    `import fs from 'node:fs/promises';
export default {
  version: 1,
  capabilities: { redirects: { formats: ['html', 'htaccess'], default: 'htaccess' } },
  validate() {},
  async deploy({ root }) {
    await fs.writeFile(${JSON.stringify(path.join(root, 'staged-root.txt'))}, root, 'utf8');
    throw new Error('simulated transport failure');
  },
};
`,
    'utf8',
  );

  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      apache: { plugin: 'folder', redirects: 'htaccess', options: { path: apacheDest } },
      netlify: { plugin: 'folder', redirects: '_redirects', options: { path: netlifyDest } },
      failing: { plugin: 'fail-after-stage', redirects: 'htaccess', options: {} },
    },
  });

  const { outputDir } = await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'guides/new/index.html': '<h1>New</h1>' },
    {
      redirects: [{ from: '/guides/old/', to: '/guides/new/' }],
      siteUrl: 'https://example.org/manual/',
    },
  );

  const manifestPath = path.join(projectRoot, '.gutendocs', 'build-manifest.json');
  const manifestBefore = await fs.readFile(manifestPath, 'utf8');
  const outputFilesBefore = await listFilesRecursive(outputDir);

  // Dry-run includes .htaccess in plan and result without creating destination
  const dryRes = await deploy({ projectRoot, target: 'apache', skipBuild: true, dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.nativeRedirectFile, '.htaccess');
  assert.ok(dryRes.plan.add.includes('.htaccess'));
  assert.ok(dryRes.result.added.includes('.htaccess'));
  await assert.rejects(() => fs.stat(apacheDest), { code: 'ENOENT' });

  // Dry-run exposes exact native rules size/sha256 and cleans up temp staging for both htaccess & _redirects
  const captureDir = path.join(projectRoot, 'deploy-plugins', 'capture-dry-run');
  await fs.mkdir(captureDir, { recursive: true });
  let capturedStage = null;
  const captureFile = path.join(root, 'dry-run-capture.json');
  await fs.writeFile(
    path.join(captureDir, 'index.mjs'),
    `import fs from 'node:fs/promises';
export default {
  version: 1,
  capabilities: { redirects: { formats: ['html', 'htaccess', '_redirects'], default: 'html' } },
  validate() {},
  async deploy({ root, files, dryRun }) {
    await fs.writeFile(${JSON.stringify(captureFile)}, JSON.stringify({ root, files, dryRun }));
  },
};
`,
    'utf8',
  );
  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      'dry-ht': { plugin: 'capture-dry-run', redirects: 'htaccess', options: {} },
      'dry-rd': { plugin: 'capture-dry-run', redirects: '_redirects', options: {} },
      apache: { plugin: 'folder', redirects: 'htaccess', options: { path: apacheDest } },
      netlify: { plugin: 'folder', redirects: '_redirects', options: { path: netlifyDest } },
      failing: { plugin: 'fail-after-stage', redirects: 'htaccess', options: {} },
    },
  });
  for (const [targetName, rulesFile, expectedRules] of [
    ['dry-ht', '.htaccess', 'RedirectMatch 301 "^/manual/guides/old/?$" "/manual/guides/new/"\n'],
    ['dry-rd', '_redirects', '/manual/guides/old/ /manual/guides/new/ 301\n'],
  ]) {
    await deploy({ projectRoot, target: targetName, skipBuild: true, dryRun: true });
    capturedStage = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    assert.equal(capturedStage.dryRun, true);
    const rulesEntry = capturedStage.files.find((f) => f.path === rulesFile);
    assert.ok(rulesEntry, `expected ${rulesFile} in dry-run staged files`);
    const expectedBuf = Buffer.from(expectedRules, 'utf8');
    assert.equal(rulesEntry.size, expectedBuf.length);
    assert.equal(
      rulesEntry.sha256,
      crypto.createHash('sha256').update(expectedBuf).digest('hex'),
    );
    await assert.rejects(() => fs.stat(capturedStage.root), { code: 'ENOENT' });
  }

  // Temp staging directory is cleaned up and state is untouched when AbortSignal cancels deploy
  const abortController = new AbortController();
  const abortCaptureFile = path.join(root, 'abort-staged-root.txt');
  const abortSignalFile = path.join(root, 'abort-trigger');
  const abortPluginDir = path.join(projectRoot, 'deploy-plugins', 'abort-after-stage');
  await fs.mkdir(abortPluginDir, { recursive: true });
  globalThis.__gdTestAbortController = abortController;
  await fs.writeFile(
    path.join(abortPluginDir, 'index.mjs'),
    `import fs from 'node:fs/promises';
export default {
  version: 1,
  capabilities: { redirects: { formats: ['html', 'htaccess'], default: 'htaccess' } },
  validate() {},
  async deploy({ root }) {
    await fs.writeFile(${JSON.stringify(abortCaptureFile)}, root, 'utf8');
    globalThis.__gdTestAbortController.abort();
    await fs.writeFile(${JSON.stringify(abortSignalFile)}, 'aborted', 'utf8');
  },
};
`,
    'utf8',
  );
  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      apache: { plugin: 'folder', redirects: 'htaccess', options: { path: apacheDest } },
      netlify: { plugin: 'folder', redirects: '_redirects', options: { path: netlifyDest } },
      failing: { plugin: 'fail-after-stage', redirects: 'htaccess', options: {} },
      aborting: { plugin: 'abort-after-stage', redirects: 'htaccess', options: {} },
    },
  });
  try {
    await assert.rejects(
      () =>
        deploy({
          projectRoot,
          target: 'aborting',
          skipBuild: true,
          signal: abortController.signal,
        }),
      (err) => err instanceof DeployError && err.code === 'DEPLOY_ABORTED',
    );
    const abortedStageRoot = await fs.readFile(abortCaptureFile, 'utf8');
    assert.notEqual(abortedStageRoot, outputDir);
    await assert.rejects(() => fs.stat(abortedStageRoot), { code: 'ENOENT' });
    await assert.rejects(() => fs.stat(getDeployStatePath(projectRoot, 'aborting')), { code: 'ENOENT' });
  } finally {
    delete globalThis.__gdTestAbortController;
  }

  // Deploy same unchanged build to both Apache (.htaccess) and Netlify (_redirects)
  await deploy({ projectRoot, target: 'apache', skipBuild: true });
  await deploy({ projectRoot, target: 'netlify', skipBuild: true });

  assert.equal(
    await fs.readFile(path.join(apacheDest, '.htaccess'), 'utf8'),
    'RedirectMatch 301 "^/manual/guides/old/?$" "/manual/guides/new/"\n',
  );
  assert.equal(
    await fs.readFile(path.join(netlifyDest, '_redirects'), 'utf8'),
    '/manual/guides/old/ /manual/guides/new/ 301\n',
  );

  // paths.output and build-manifest.json remain byte-for-byte untouched
  assert.deepEqual(await listFilesRecursive(outputDir), outputFilesBefore);
  assert.equal(await fs.readFile(manifestPath, 'utf8'), manifestBefore);

  // Temp staging directory is cleaned up when adapter fails
  await assert.rejects(
    () => deploy({ projectRoot, target: 'failing', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'DEPLOY_FAILED',
  );
  seenTempRoot = await fs.readFile(path.join(root, 'staged-root.txt'), 'utf8');
  assert.notEqual(seenTempRoot, outputDir);
  assert.ok(seenTempRoot.startsWith(os.tmpdir()));
  await assert.rejects(() => fs.stat(seenTempRoot), { code: 'ENOENT' });
});

test('exclusions reject excluding native rules, redirect stubs, redirect destinations, and managed cleanup paths', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const dest = path.join(root, 'site');

  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'guides/new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/guides/old/', to: '/guides/new/' }] },
  );

  // 1. Exclude native rules file (including dot-wildcard .*)
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'guides/new/index.html': '<h1>New</h1>', 'extra.txt': 'ok' },
    { redirects: [{ from: '/guides/old/', to: '/guides/new/' }] },
  );
  await writeProjectConfig(projectRoot, {
    deploy: {
      t1: { plugin: 'folder', redirects: 'htaccess', options: { path: dest, exclude: ['.htaccess'] } },
      t2: { plugin: 'folder', redirects: '_redirects', options: { path: dest, exclude: ['_redirects'] } },
      t3: { plugin: 'folder', redirects: 'html', options: { path: dest, exclude: ['guides/old/**'] } },
      t4: { plugin: 'folder', redirects: 'html', options: { path: dest, exclude: ['guides/new/'] } },
      t5: { plugin: 'folder', redirects: 'htaccess', options: { path: dest, exclude: ['.*'] } },
      unrelated: { plugin: 'folder', redirects: 'htaccess', options: { path: path.join(root, 'site-unrelated'), exclude: ['extra.txt'] } },
    },
  });

  for (const target of ['t1', 't2', 't3', 't4', 't5']) {
    await assert.rejects(
      () => deploy({ projectRoot, target, skipBuild: true }),
      (err) => err instanceof DeployError && err.code === 'REDIRECT_EXCLUDED' && err.stage === 'plan',
      `Expected ${target} to fail with REDIRECT_EXCLUDED`,
    );
  }

  // Excluding an unrelated file succeeds alongside active redirects
  const unrelatedDest = path.join(root, 'site-unrelated');
  const unrelatedRes = await deploy({ projectRoot, target: 'unrelated', skipBuild: true });
  assert.equal(unrelatedRes.excludedCount, 1);
  assert.equal(await fs.readFile(path.join(unrelatedDest, '.htaccess'), 'utf8'), 'RedirectMatch 301 "^/guides/old/?$" "/guides/new/"\n');
  await assert.rejects(() => fs.stat(path.join(unrelatedDest, 'extra.txt')), { code: 'ENOENT' });

  // 2. Establish managed .htaccess, then switch to html while excluding .htaccess -> must refuse!
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });
  await deploy({ projectRoot, target: 'live', skipBuild: true });

  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: 'html', options: { path: dest, exclude: ['.htaccess'] } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'REDIRECT_EXCLUDED',
  );
});

test('folder adapter enforces unmanaged/modified native rules refusal, format switches, zero-redirect cleanup, retirement, and same-format shrinking', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const dest = path.join(root, 'site');
  await fs.mkdir(dest, { recursive: true });

  const redirectsTwo = [
    { from: '/alpha/', to: '/target/' },
    { from: '/beta/', to: '/target/' },
  ];
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'target/index.html': '<h1>Target</h1>' },
    { redirects: redirectsTwo },
  );
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });

  // 1. Unmanaged .htaccess exists with EXACT SAME bytes as generated -> STILL REFUSED (including dry-run and --delete!)
  const exactRules = generateHtaccess(redirectsTwo);
  await fs.writeFile(path.join(dest, '.htaccess'), exactRules, 'utf8');

  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, dryRun: true }),
    (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
  );
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
  );

  // Symlink at .htaccess is also refused
  await fs.unlink(path.join(dest, '.htaccess'));
  const outsideFile = path.join(root, 'outside-ht');
  await fs.writeFile(outsideFile, 'precious', 'utf8');
  await fs.symlink(outsideFile, path.join(dest, '.htaccess'));
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
  );
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'precious');
  await fs.unlink(path.join(dest, '.htaccess'));

  // 2. Verified absence -> deploy succeeds and records managedRedirectFiles: ['.htaccess']
  await deploy({ projectRoot, target: 'live', skipBuild: true });
  assert.equal(await fs.readFile(path.join(dest, '.htaccess'), 'utf8'), exactRules);

  // Verify --delete also refuses unmanaged file on a fresh unmanaged target
  const dest2 = path.join(root, 'site-unmanaged-del');
  await writeProjectConfig(projectRoot, {
    deploy: {
      live2: { plugin: 'folder', redirects: 'html', options: { path: dest2 } },
    },
  });
  await deploy({ projectRoot, target: 'live2', skipBuild: true });
  await fs.writeFile(path.join(dest2, '.htaccess'), exactRules, 'utf8');
  await writeProjectConfig(projectRoot, {
    deploy: {
      live2: { plugin: 'folder', redirects: 'htaccess', options: { path: dest2 } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live2', skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
  );

  // 3. Externally modified managed .htaccess -> refused even on unchanged plan, dry-run, and --delete!
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });
  await fs.writeFile(path.join(dest, '.htaccess'), `${exactRules}# manual edit\n`, 'utf8');
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, dryRun: true }),
    (err) => err instanceof DeployError && err.code === 'MODIFIED_REDIRECT_FILE',
  );
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'MODIFIED_REDIRECT_FILE',
  );
  // Restore original managed bytes
  await fs.writeFile(path.join(dest, '.htaccess'), exactRules, 'utf8');

  // 4. Same format with fewer non-zero redirects replaces owned file WITHOUT requiring --delete
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'target/index.html': '<h1>Target</h1>' },
    { redirects: [{ from: '/alpha/', to: '/target/' }] },
  );
  await deploy({ projectRoot, target: 'live', skipBuild: true });
  assert.equal(
    await fs.readFile(path.join(dest, '.htaccess'), 'utf8'),
    'RedirectMatch 301 "^/alpha/?$" "/target/"\n',
  );

  // 5. Format switch htaccess -> _redirects: stops without --delete, succeeds with --delete
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: '_redirects', options: { path: dest } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'STALE_NATIVE_REDIRECTS' && /--delete/.test(err.hint ?? ''),
  );
  // Verify _redirects was NOT written when preflight aborted
  await assert.rejects(() => fs.stat(path.join(dest, '_redirects')), { code: 'ENOENT' });

  const switchRes = await deploy({ projectRoot, target: 'live', skipBuild: true, delete: true });
  assert.ok(switchRes.result.deleted.includes('.htaccess'));
  await assert.rejects(() => fs.stat(path.join(dest, '.htaccess')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(dest, '_redirects'), 'utf8'), '/alpha/ /target/ 301\n');

  // 6. Removal to zero redirects: refuses if modified even with --delete; stops without --delete; deletes with --delete
  await writeRedirectBuild(projectRoot, { 'index.html': '<h1>Home</h1>', 'target/index.html': '<h1>Target</h1>' });
  await fs.writeFile(path.join(dest, '_redirects'), '/alpha/ /target/ 301\n# custom\n', 'utf8');
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true, delete: true }),
    (err) => err instanceof DeployError && err.code === 'MODIFIED_REDIRECT_FILE',
  );
  await fs.writeFile(path.join(dest, '_redirects'), '/alpha/ /target/ 301\n', 'utf8');
  await assert.rejects(
    () => deploy({ projectRoot, target: 'live', skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'STALE_NATIVE_REDIRECTS',
  );
  await deploy({ projectRoot, target: 'live', skipBuild: true, delete: true });
  await assert.rejects(() => fs.stat(path.join(dest, '_redirects')), { code: 'ENOENT' });

  // 7. Stale native file already absent at destination -> retires cleanly without --delete
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'target/index.html': '<h1>Target</h1>' },
    { redirects: [{ from: '/alpha/', to: '/target/' }] },
  );
  const reDeploy = await deploy({ projectRoot, target: 'live', skipBuild: true });
  assert.equal(await fs.readFile(path.join(dest, '_redirects'), 'utf8'), '/alpha/ /target/ 301\n');
  // User manually deleted _redirects and switched to html
  await fs.unlink(path.join(dest, '_redirects'));
  await writeProjectConfig(projectRoot, {
    deploy: {
      live: { plugin: 'folder', redirects: 'html', options: { path: dest } },
    },
  });
  await deploy({ projectRoot, target: 'live', skipBuild: true });
  const retiredState = await readDeployState({
    projectRoot,
    target: 'live',
    plugin: 'folder',
    destinationKey: reDeploy.destinationKey,
  });
  assert.deepEqual(retiredState.state?.managedRedirectFiles, []);
  assert.ok(!retiredState.state?.files.some((f) => f.path === '_redirects'));
});

test('rsync and sftp adapters enforce remote preflight for unmanaged, modified, and stale native redirect rules', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);

  // Set up rsync fake-ssh remote
  const rsyncHome = path.join(root, 'rsync-home');
  const rsyncWebroot = path.join(rsyncHome, 'public_html', 'docs');
  await fs.mkdir(rsyncWebroot, { recursive: true });
  const fakeSsh = await createFakeSshWrapper({
    binDir: path.join(root, 'bin'),
    fakeHomeDir: rsyncHome,
    logFile: path.join(root, 'rsync-ssh.log'),
  });

  // Set up readable SFTP server
  const sftpHome = path.join(root, 'sftp-home');
  const sftpWebroot = path.join(sftpHome, 'public_html', 'docs');
  await fs.mkdir(sftpWebroot, { recursive: true });
  const sftpServer = await startReadableSftpServer({ homeDir: sftpHome, username: 'docs' });
  t.after(() => sftpServer.close());
  const knownHosts = path.join(root, 'known_hosts');
  await fs.writeFile(knownHosts, `[127.0.0.1]:${sftpServer.port} ${sftpServer.hostPublicKeyLine}\n`, 'utf8');

  const env = {
    ...process.env,
    GUTENDOCS_SSH_BIN: fakeSsh,
    GUTENDOCS_SSH_KNOWN_HOSTS: knownHosts,
    GUTENDOCS_SSH_PRIVATE_KEY: sftpServer.clientPrivateKey,
  };

  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }] },
  );

  for (const [label, targetName, plugin, options, webroot] of [
    ['rsync', 'rsync-ht', 'rsync', { host: 'hetzner', path: '~/public_html/docs' }, rsyncWebroot],
    [
      'sftp',
      'sftp-ht',
      'sftp',
      { host: '127.0.0.1', port: sftpServer.port, user: 'docs', path: '~/public_html/docs' },
      sftpWebroot,
    ],
  ]) {
    await writeProjectConfig(projectRoot, {
      deploy: {
        [targetName]: { plugin, redirects: 'htaccess', options },
      },
    });

    // 1. Unmanaged .htaccess refused before transfer (even in dry-run)
    await fs.writeFile(path.join(webroot, '.htaccess'), 'Options -Indexes\n', 'utf8');
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true, dryRun: true, env }),
      (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
      `${label}: expected UNMANAGED_REDIRECT_FILE on dry-run`,
    );
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true, env }),
      (err) => err instanceof DeployError && err.code === 'UNMANAGED_REDIRECT_FILE',
      `${label}: expected UNMANAGED_REDIRECT_FILE on deploy`,
    );
    // Remote index.html was never written because preflight aborted first
    await assert.rejects(() => fs.stat(path.join(webroot, 'index.html')), { code: 'ENOENT' });

    // 2. Remove unmanaged file -> deploy succeeds and writes .htaccess
    await fs.unlink(path.join(webroot, '.htaccess'));
    await deploy({ projectRoot, target: targetName, skipBuild: true, env });
    assert.equal(
      await fs.readFile(path.join(webroot, '.htaccess'), 'utf8'),
      'RedirectMatch 301 "^/old/?$" "/new/"\n',
    );

    // 3. Externally modified remote .htaccess refused even on unchanged plan
    await fs.writeFile(path.join(webroot, '.htaccess'), 'RedirectMatch 301 "^/old/?$" "/hijack/"\n', 'utf8');
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true, dryRun: true, env }),
      (err) => err instanceof DeployError && err.code === 'MODIFIED_REDIRECT_FILE',
      `${label}: expected MODIFIED_REDIRECT_FILE`,
    );
    // Restore managed bytes
    await fs.writeFile(path.join(webroot, '.htaccess'), 'RedirectMatch 301 "^/old/?$" "/new/"\n', 'utf8');

    // 4. Switch to html -> stops with STALE_NATIVE_REDIRECTS without --delete, deletes cleanly with --delete
    await writeProjectConfig(projectRoot, {
      deploy: {
        [targetName]: { plugin, redirects: 'html', options },
      },
    });
    await assert.rejects(
      () => deploy({ projectRoot, target: targetName, skipBuild: true, env }),
      (err) => err instanceof DeployError && err.code === 'STALE_NATIVE_REDIRECTS',
      `${label}: expected STALE_NATIVE_REDIRECTS`,
    );
    await deploy({ projectRoot, target: targetName, skipBuild: true, delete: true, env });
    await assert.rejects(() => fs.stat(path.join(webroot, '.htaccess')), { code: 'ENOENT' });
  }
});

test('--skip-build manifest verification detects tampered stubs, removed/missing redirects, siteUrl drift, missing destinations, chains, and self-redirects', async (t) => {
  const { root, projectRoot } = await createTempWorkspace(t);
  const dest = path.join(root, 'site');
  const manifestPath = path.join(projectRoot, '.gutendocs', 'build-manifest.json');

  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      default: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });

  // Helper to rewrite manifest JSON and recompute file hashes so file-level verification passes,
  // isolating the redirect-level verification checks!
  async function writeManifestWithRehashedFiles(outputDir, mutateManifest) {
    const base = await createBuildManifest({ projectRoot, outputDir });
    const mutated = mutateManifest(base);
    await fs.writeFile(manifestPath, `${JSON.stringify(mutated, null, 2)}\n`, 'utf8');
  }

  // 1. Legacy v1 manifest without `redirects` field works seamlessly when no stubs exist
  const { outputDir } = await writeRedirectBuild(projectRoot, { 'index.html': '<h1>V1</h1>' });
  const v1Verified = await verifyBuildManifest({ projectRoot, outputDir, siteUrl: 'https://example.org/manual/' });
  assert.deepEqual(v1Verified.redirects, []);
  assert.equal(v1Verified.redirectSiteUrl, null);

  // 2. SiteUrl drift on --skip-build (manifest built for /manual/, config changed to /other/ or removed)
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }], siteUrl: 'https://example.org/manual/' },
  );
  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/other/',
    deploy: {
      default: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_SITE_URL_MISMATCH',
  );
  await writeProjectConfig(projectRoot, {
    deploy: {
      default: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_SITE_URL_MISMATCH',
  );

  // Restore matching siteUrl for remaining tampering tests
  await writeProjectConfig(projectRoot, {
    siteUrl: 'https://example.org/manual/',
    deploy: {
      default: { plugin: 'folder', redirects: 'htaccess', options: { path: dest } },
    },
  });

  // 3. Modified stub HTML (even with manifest.files rehashed to match tampered stub!)
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }], siteUrl: 'https://example.org/manual/' },
  );
  await fs.writeFile(
    path.join(outputDir, 'old', 'index.html'),
    renderRedirectStub({ from: '/old/', to: '/evil/' }, 'https://example.org/manual/'),
    'utf8',
  );
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/old/', to: '/new/', status: 301 }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_STUB_MISMATCH',
  );

  // 4. Removed row from manifest.redirects (reverse-check catches unlisted stub!)
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    {
      redirects: [
        { from: '/old-a/', to: '/new/' },
        { from: '/old-b/', to: '/new/' },
      ],
      siteUrl: 'https://example.org/manual/',
    },
  );
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/old-a/', to: '/new/', status: 301 }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_MISSING' && err.path === 'old-b/index.html',
  );

  // 5. Entire manifest.redirects field deleted when stub exists in output (reverse-check!)
  await writeManifestWithRehashedFiles(outputDir, (m) => {
    const copy = { ...m };
    delete copy.redirects;
    delete copy.redirectSiteUrl;
    return copy;
  });
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_MISSING',
  );

  // 6. Missing stub and missing destination index.html
  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }], siteUrl: 'https://example.org/manual/' },
  );
  await fs.rm(path.join(outputDir, 'old'), { recursive: true, force: true });
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/old/', to: '/new/', status: 301 }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_INVALID' && err.path === 'old/index.html',
  );

  await writeRedirectBuild(
    projectRoot,
    { 'index.html': '<h1>Home</h1>', 'new/index.html': '<h1>New</h1>' },
    { redirects: [{ from: '/old/', to: '/new/' }], siteUrl: 'https://example.org/manual/' },
  );
  await fs.rm(path.join(outputDir, 'new'), { recursive: true, force: true });
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/old/', to: '/new/', status: 301 }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_INVALID' && err.path === 'new/index.html',
  );

  // 7. Redirect chain, cycle, and self-redirect in manifest
  await writeRedirectBuild(projectRoot, {
    'index.html': '<h1>Home</h1>',
    'a/index.html': '<h1>A</h1>',
    'b/index.html': '<h1>B</h1>',
    'c/index.html': '<h1>C</h1>',
  });
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [
      { from: '/a/', to: '/b/', status: 301 },
      { from: '/b/', to: '/c/', status: 301 },
    ],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_INVALID',
  );

  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [
      { from: '/a/', to: '/b/', status: 301 },
      { from: '/b/', to: '/a/', status: 301 },
    ],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_INVALID',
  );

  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/a/', to: '/a/', status: 301 }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_REDIRECT_INVALID',
  );

  // 8. Unsorted redirects & extra key in manifest.redirects entry
  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [
      { from: '/b/', to: '/c/', status: 301 },
      { from: '/a/', to: '/c/', status: 301 },
    ],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_INVALID',
  );

  await writeManifestWithRehashedFiles(outputDir, (m) => ({
    ...m,
    redirects: [{ from: '/a/', to: '/c/', status: 301, extra: 'tampered' }],
    redirectSiteUrl: 'https://example.org/manual/',
  }));
  await assert.rejects(
    () => deploy({ projectRoot, skipBuild: true }),
    (err) => err instanceof DeployError && err.code === 'MANIFEST_INVALID',
  );

  // Confirm deploy state was never created by any failed verification
  await assert.rejects(() => fs.stat(getDeployStatePath(projectRoot, 'default')), { code: 'ENOENT' });
});
