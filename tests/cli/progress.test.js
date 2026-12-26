import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgress, sanitizeCliText } from '../../src/cli/progress.js';

function createHarness({ isTTY = true, env = { LANG: 'en_US.UTF-8' }, quiet = false, projectRoot, secrets } = {}) {
  const chunks = [];
  const stream = {
    isTTY,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };
  const progress = createProgress({ stream, env, quiet, projectRoot, secrets });
  return {
    progress,
    chunks,
    get raw() {
      return chunks.join('');
    },
  };
}

test('API contract: exposes flat methods returning void, no interrupt/getTimings, and zero animation timers', () => {
  let intervalCalls = 0;
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (...args) => {
    intervalCalls += 1;
    return origSetInterval(...args);
  };

  try {
    for (const isTTY of [true, false]) {
      const h = createHarness({ isTTY });
      assert.equal('interrupt' in h.progress, false);
      assert.equal('getTimings' in h.progress, false);
      assert.deepEqual(Object.keys(h.progress).sort(), [
        'cancel',
        'done',
        'fail',
        'finish',
        'heading',
        'phase',
        'start',
        'update',
        'warn',
      ]);

      assert.equal(h.progress.heading({ command: 'build', title: 'My Docs', includeDrafts: true }), undefined);
      assert.equal(h.progress.start('render', 'Rendering pages', { current: 0, total: 3 }), undefined);
      assert.equal(h.progress.update({ current: 1, total: 3 }), undefined);
      assert.equal(h.progress.phase('assets', 'Processing assets', { bytes: 2048 }), undefined);
      assert.equal(h.progress.warn('Warning: sample'), undefined);
      assert.equal(h.progress.done('Rendered 3 pages'), undefined);
      assert.equal(h.progress.finish(), undefined);

      assert.doesNotMatch(h.raw, /\x1b|\r/, 'Must never emit ANSI escapes or carriage returns');
    }
    assert.equal(intervalCalls, 0, 'Must never create setInterval animation timers');
  } finally {
    globalThis.setInterval = origSetInterval;
  }
});

test('emits immediate heading, stage transitions, changed real counts, and ASCII fallback', () => {
  const h = createHarness({ isTTY: true });
  h.progress.heading({ command: 'build', title: 'My Docs', includeDrafts: true });
  h.progress.heading({ command: 'deploy', title: 'Ignored', target: 'prod' }); // duplicate ignored

  assert.deepEqual(h.chunks, ['==> Building My Docs (including drafts)\n']);

  h.progress.start('render', 'Rendering pages', { current: 0, total: 4 });
  assert.equal(h.chunks[1], '    - Rendering pages  0 / 4\n');

  // Unchanged count emits nothing; changed count emits immediately
  h.progress.update({ current: 0, total: 4 });
  assert.equal(h.chunks.length, 2);
  h.progress.update({ current: 2, total: 4 });
  assert.equal(h.chunks[2], '    - Rendering pages  2 / 4\n');

  // Invalid metrics are ignored
  for (const bad of [
    { current: -1, total: 4 },
    { current: 5, total: 4 },
    { current: 0, total: 0 },
    { current: 1.5, total: 4 },
    { current: 1, total: 2, bytes: 10 },
    { bytes: -1 },
    { bytes: 2048, totalBytes: 1024 },
    { bytes: 0, totalBytes: 0 },
    null,
  ]) {
    const before = h.chunks.length;
    h.progress.update(bad);
    assert.equal(h.chunks.length, before, `Invalid metric must not emit: ${JSON.stringify(bad)}`);
  }

  // Phase transition emits immediately; omitted label reverts to stage label
  h.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 1024, totalBytes: 4096 });
  assert.equal(h.chunks[h.chunks.length - 1], '    - Downloading WordPress 7.2  1 KiB / 4 KiB\n');
  h.progress.update({ bytes: 1048575 });
  assert.equal(h.chunks[h.chunks.length - 1], '    - Downloading WordPress 7.2  1 MiB\n');
  h.progress.update({ bytes: 1048576 }); // still formats as "1 MiB" -> no duplicate emission
  assert.equal(h.chunks[h.chunks.length - 1], '    - Downloading WordPress 7.2  1 MiB\n');
  const lenBeforeSame = h.chunks.length;
  h.progress.update({ bytes: 1048576 });
  assert.equal(h.chunks.length, lenBeforeSame);

  h.progress.phase('boot');
  assert.equal(h.chunks[h.chunks.length - 1], '    - Rendering pages\n');
  const lenBeforeDupPhase = h.chunks.length;
  h.progress.phase('boot2', 'Rendering pages');
  assert.equal(h.chunks.length, lenBeforeDupPhase, 'Identical phase label+metric must not emit a duplicate line');

  h.progress.done();
  assert.equal(h.chunks[h.chunks.length - 1], '    ✓ Rendering pages\n');

  // Duplicate stage ID and orphan calls are ignored
  const beforeOrphans = h.chunks.length;
  h.progress.start('render', 'Duplicate stage');
  h.progress.phase('orphan', 'Orphan');
  h.progress.update({ current: 1, total: 2 });
  h.progress.done();
  assert.equal(h.chunks.length, beforeOrphans);

  // Interactive standalone build finish emits Next hint once (idempotent)
  h.progress.finish();
  assert.equal(h.chunks[h.chunks.length - 1], '    Next: gutendocs preview\n');
  const afterFinish = h.chunks.length;
  h.progress.finish();
  h.progress.start('late', 'Ignored');
  assert.equal(h.chunks.length, afterFinish);

  // ASCII fallback on C locale
  const ascii = createHarness({ isTTY: false, env: { LC_ALL: 'C', LANG: 'en_US.UTF-8' } });
  ascii.progress.start('check', 'Checking project');
  ascii.progress.done();
  ascii.progress.start('wp', 'Starting WordPress');
  ascii.progress.fail('Error [playground]: Failed.');
  assert.equal(
    ascii.raw,
    '    - Checking project\n    [ok] Checking project\n    - Starting WordPress\n    [failed] Starting WordPress\nError [playground]: Failed.\n',
  );
});

test('heading formats for edit, preview, and deploy (dry-run vs live) and Next hint gating', () => {
  const cases = [
    [{ command: 'edit', title: 'Docs' }, '==> Starting editor for Docs\n', false],
    [{ command: 'preview', title: 'Docs', includeDrafts: true }, '==> Previewing Docs (including drafts)\n', false],
    [{ command: 'deploy', title: 'Docs', target: 'staging', dryRun: true }, '==> Dry-run deploy Docs to staging\n', false],
    [{ command: 'deploy', title: 'Docs', target: 'prod', dryRun: false }, '==> Deploying Docs to prod\n', false],
    [{ command: 'build', title: 'Docs' }, '==> Building Docs\n', true],
    [{ command: 'update-wordpress', title: 'Docs' }, '==> Updating WordPress for Docs\n', false],
  ];
  for (const [opts, expectedHeading, expectHint] of cases) {
    const h = createHarness({ isTTY: true });
    h.progress.heading(opts);
    assert.equal(h.chunks[0], expectedHeading);
    h.progress.start('s1', 'Working');
    h.progress.done();
    h.progress.finish();
    assert.equal(h.raw.includes('    Next: gutendocs preview\n'), expectHint);
  }

  // Non-TTY / CI / TERM=dumb suppress Next hint
  for (const cfg of [
    { isTTY: false, env: { LANG: 'en_US.UTF-8' } },
    { isTTY: true, env: { LANG: 'en_US.UTF-8', CI: '1' } },
    { isTTY: true, env: { LANG: 'en_US.UTF-8', TERM: 'dumb' } },
  ]) {
    const h = createHarness(cfg);
    h.progress.heading({ command: 'build', title: 'Docs' });
    h.progress.start('s1', 'Checking');
    h.progress.done();
    h.progress.finish();
    assert.doesNotMatch(h.raw, /Next: gutendocs preview/);
  }
});

test('quiet mode suppresses progress chrome while preserving warnings and fail diagnostics', () => {
  const h = createHarness({ isTTY: true, quiet: true });
  h.progress.heading({ command: 'build', title: 'My Docs' });
  h.progress.start('check', 'Checking project');
  h.progress.phase('parse', 'Parsing');
  h.progress.update({ current: 1, total: 2 });
  h.progress.warn('Warning: Deprecated option');
  h.progress.done();
  h.progress.start('wp', 'Starting WordPress');
  h.progress.fail('Error [playground]: Failed to boot.');
  h.progress.fail('Error [playground]: Duplicate ignored.');

  assert.equal(h.raw, 'Warning: Deprecated option\nError [playground]: Failed to boot.\n');

  const quietOk = createHarness({ isTTY: true, quiet: true });
  quietOk.progress.heading({ command: 'build', title: 'My Docs' });
  quietOk.progress.start('check', 'Checking');
  quietOk.progress.done();
  quietOk.progress.finish();
  assert.equal(quietOk.raw, '');
});

test('fail uses active phase label, cancel emits clear output without Error block, and both are idempotent', () => {
  const failH = createHarness({ isTTY: true });
  failH.progress.heading({ command: 'build', title: 'My Docs' });
  failH.progress.start('wordpress', 'Starting WordPress 7.2');
  failH.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 2048 });
  failH.progress.fail('Error [playground]: Timed out.\nFix: Retry.');
  failH.progress.fail('Error [playground]: Duplicate.');
  assert.equal(
    failH.raw,
    [
      '==> Building My Docs',
      '    - Starting WordPress 7.2',
      '    - Downloading WordPress 7.2  2 KiB',
      '    ✗ Downloading WordPress 7.2',
      'Error [playground]: Timed out.',
      'Fix: Retry.',
      '',
    ].join('\n'),
  );

  // Idle fail prints diagnostic without fake stage row
  const idleFail = createHarness({ isTTY: true });
  idleFail.progress.fail('Error [config]: Invalid gutendocs.json.');
  assert.equal(idleFail.raw, 'Error [config]: Invalid gutendocs.json.\n');

  // Cancel emits clear output, suppresses Next hint, and is idempotent
  const cancelH = createHarness({ isTTY: true });
  cancelH.progress.heading({ command: 'build', title: 'My Docs' });
  cancelH.progress.start('render', 'Rendering pages');
  cancelH.progress.cancel();
  const afterCancel = cancelH.chunks.length;
  cancelH.progress.cancel();
  cancelH.progress.fail('Late error ignored');
  cancelH.progress.finish();
  assert.equal(cancelH.chunks.length, afterCancel);
  assert.equal(
    cancelH.raw,
    '==> Building My Docs\n    - Rendering pages\n    Cancelled: Rendering pages\n',
  );
  assert.doesNotMatch(cancelH.raw, /\x1b|\r|Error \[/);

  // Unfinished finish() suppresses Next hint
  const unfinishedH = createHarness({ isTTY: true });
  unfinishedH.progress.heading({ command: 'build', title: 'My Docs' });
  unfinishedH.progress.start('render', 'Rendering pages');
  unfinishedH.progress.finish();
  assert.doesNotMatch(unfinishedH.raw, /Next: gutendocs preview/);
});

test('sanitizeCliText and progress redaction protect secrets, auth tokens, private paths, and control escapes', () => {
  const fakePem =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACmZha2U=\n-----END OPENSSH PRIVATE KEY-----';
  const env = {
    LANG: 'en_US.UTF-8',
    HOME: '/home/alice',
    TMPDIR: '/tmp',
    DEPLOY_SECRET_TOKEN: 'envSuperSecret9876',
  };
  const projectRoot = '/tmp/my-docs-project';
  const secrets = ['explicitExtraSecret42'];

  const rawDiagnostic = [
    'Error [deploy] (path=/tmp/my-docs-project/gutendocs.json): Failed sync',
    'Launch: http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456',
    'Cookie: gutendocs_gateway_session=supersecretcookie; wordpress_logged_in_a1b2c3=wpsecret1',
    'x-gutendocs-internal-secret: internal-secret-val',
    'Authorization: Bearer my_secret_token_999',
    'URL: https://alice:s3cr3tPass@host.example/repo?token=querySecret123',
    'KV: password="top-secret-password" MY_API_KEY=ghp_1234567890abcdef1234567890',
    `PEM: ${fakePem}`,
    "SSH: sshpass -p sshPass123 Enter passphrase for key '/home/alice/.ssh/id_ed25519': keyPass456",
    'Known: envSuperSecret9876 explicitExtraSecret42',
    'Paths: /tmp/my-docs-project/docs/pages/index.md /tmp/my-docs-project/node_modules/@wp-playground/cli/index.js /home/alice/.wordpress-playground/7.2.zip /tmp/gutendocs-run-42/bootstrap.json ~/.ssh/known_hosts.',
    'Escape: \x1bc\x1b[31mRED\x1b[0m\x1b]0;hijack\x07',
  ].join('\n');

  const sanitized = sanitizeCliText(rawDiagnostic, { env, projectRoot, secrets });
  for (const leaked of [
    'abcdefghijklmnopqrstuvwxyz123456',
    'supersecretcookie',
    'wpsecret1',
    'internal-secret-val',
    'my_secret_token_999',
    's3cr3tPass',
    'querySecret123',
    'top-secret-password',
    'ghp_1234567890abcdef1234567890',
    'b3BlbnNzaC1rZXktdjE',
    'sshPass123',
    'keyPass456',
    'envSuperSecret9876',
    'explicitExtraSecret42',
    '/home/alice/.ssh/id_ed25519',
    '~/.ssh/known_hosts',
    'node_modules/@wp-playground/cli',
    '/home/alice/.wordpress-playground',
    '/tmp/gutendocs-run-42',
    '\x1b',
  ]) {
    assert.ok(!sanitized.includes(leaked), `Leaked forbidden substring: ${leaked}`);
  }
  assert.ok(sanitized.includes('path=gutendocs.json'));
  assert.ok(sanitized.includes('docs/pages/index.md'));
  assert.ok(sanitized.includes('<dependency>'));
  assert.ok(sanitized.includes('<cache>'));
  assert.ok(sanitized.includes('<temp>'));
  assert.ok(sanitized.includes('<ssh>.'));

  // Suspicious stage labels fall back to Working
  const h = createHarness({ isTTY: true, env, projectRoot, secrets });
  const badLabels = [
    'http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456',
    'Authorization: Bearer my_secret_token_999',
    'Reading /home/alice/.ssh/id_ed25519',
    '{"host":"prod","token":"secret123"}',
    'Error: boom\n    at Object.run (/tmp/foo.js:1:1)',
  ];
  badLabels.forEach((label, idx) => {
    h.progress.start(`s${idx}`, label);
    assert.equal(h.chunks[h.chunks.length - 1], '    - Working\n');
    h.progress.done();
  });
});

test('does not attach process signal listeners or write to stdout', () => {
  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');
  let stdoutWrites = 0;
  const origStdoutWrite = process.stdout.write;
  process.stdout.write = (...args) => {
    stdoutWrites += 1;
    return origStdoutWrite.apply(process.stdout, args);
  };
  try {
    const h = createHarness({ isTTY: true });
    h.progress.heading({ command: 'build', title: 'My Docs' });
    h.progress.start('check', 'Checking');
    h.progress.done();
    h.progress.finish();
  } finally {
    process.stdout.write = origStdoutWrite;
  }
  assert.equal(stdoutWrites, 0);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
});
