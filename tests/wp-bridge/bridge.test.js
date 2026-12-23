import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FileIpcServer } from '../../src/playground/ipc.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_DIR = path.join(REPO_ROOT, 'src', 'wp-bridge');

function collectPhpFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectPhpFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.php')) acc.push(full);
  }
  return acc;
}

test('all PHP files in src/wp-bridge/ pass php -l syntax validation', () => {
  const phpFiles = collectPhpFiles(BRIDGE_DIR);
  assert.ok(phpFiles.length >= 6, 'expected bridge loader and include PHP files');
  for (const file of phpFiles) {
    const out = execFileSync('php', ['-l', file], { encoding: 'utf8' });
    assert.match(out, /No syntax errors detected/);
  }
});

test('PHP IPC client exchanges atomic envelopes with Node FileIpcServer', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-'));
  const sessionId = 'php-ipc-test-session';

  // Start real Node FileIpcServer
  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'ping') {
        return { status: 'ok', currentHash: null, pong: env.payload?.nonce ?? 'yes' };
      }
      return { status: 'invalid', currentHash: null, message: 'unexpected op' };
    },
  });
  server.start();

  try {
    // Run PHP CLI loading src/wp-bridge/includes/ipc.php against our live Node FileIpcServer
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() {
        return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)});
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $reply = gutendocs_ipc_request('ping', null, null, array('nonce' => 'abc123'), 5000);
      echo json_encode($reply);
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.pong, 'abc123');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PHP IPC client reconciles a timed-out / lost reply via the result operation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-php-ipc-timeout-'));
  const sessionId = 'php-ipc-timeout-session';
  let saveRuns = 0;

  const server = new FileIpcServer({
    ipcDir: dir,
    sessionId,
    pollIntervalMs: 10,
    handler: async (env) => {
      if (env.operation === 'save') {
        saveRuns += 1;
        // Delay longer than PHP's 300ms initial wait so PHP times out and reconciles via `result`
        await new Promise((r) => setTimeout(r, 450));
        return { status: 'ok', currentHash: 'a'.repeat(64), key: env.key };
      }
      return { status: 'invalid', currentHash: null, message: 'unexpected' };
    },
  });
  server.start();

  try {
    const phpScript = `
      define('ABSPATH', '/tmp/');
      function wp_json_encode($v) { return json_encode($v); }
      function gutendocs_bridge_config() {
        return array('ipcDir' => ${JSON.stringify(dir)}, 'sessionId' => ${JSON.stringify(sessionId)});
      }
      require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'ipc.php'))};
      $reply = gutendocs_ipc_request('save', 'pages/index', null, array('metadata' => array('title' => 'T')), 300, 'req_slow_save_001');
      echo json_encode($reply);
    `;
    const { stdout } = await execFileAsync('php', ['-r', phpScript], { encoding: 'utf8' });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.reconciledRequestId, 'req_slow_save_001');
    assert.equal(parsed.currentHash, 'a'.repeat(64));
    assert.equal(saveRuns, 1, 'reconciliation must return cached outcome without re-running mutation');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PHP bridge helper gutendocs_compute_sibling_key handles leaf and nested index documents', () => {
  const phpScript = `
    define('ABSPATH', '/tmp/');
    require_once ${JSON.stringify(path.join(BRIDGE_DIR, 'includes', 'sync.php'))};
    echo json_encode(array(
      'leaf' => gutendocs_compute_sibling_key('pages/getting-started/install', 'setup'),
      'dirIndex' => gutendocs_compute_sibling_key('pages/getting-started/index', 'start-here'),
      'rootIndex' => gutendocs_compute_sibling_key('pages/index', 'home')
    ));
  `;
  const stdout = execFileSync('php', ['-r', phpScript], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.leaf, 'pages/getting-started/setup');
  assert.equal(parsed.dirIndex, 'pages/start-here/index');
  assert.equal(parsed.rootIndex, 'pages/home');
});
