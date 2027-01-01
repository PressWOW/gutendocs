import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');
const HELP_ENV = { ...process.env, LANG: 'en_US.UTF-8' };

const SUBCOMMANDS = [
  { name: 'init', hasQuiet: false, expectedUsage: /Usage: gutendocs init \[directory\]/ },
  {
    name: 'edit',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs edit \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/,
  },
  {
    name: 'preview',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs preview \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/,
  },
  { name: 'check', hasQuiet: false, expectedUsage: /Usage: gutendocs check/ },
  {
    name: 'build',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs build \[--output <folder>\] \[--include-drafts\] \[-q\|--quiet\]/,
  },
  {
    name: 'serve',
    hasQuiet: false,
    expectedUsage: /Usage: gutendocs serve \[--output <folder>\] \[--host HOST\] \[--port N\] \[--no-open\]/,
  },
  {
    name: 'scaffold',
    hasQuiet: false,
    expectedUsage: /gutendocs scaffold block <slug>[\s\S]*gutendocs scaffold theme <slug> --type=classic\|block/,
  },
  { name: 'skill', hasQuiet: false, expectedUsage: /Usage: gutendocs skill install --global/ },
];

function createBufferStream({ isTTY = false, columns = 80 } = {}) {
  let text = '';
  return {
    isTTY,
    columns,
    write(chunk) {
      text += String(chunk);
      return true;
    },
    toString() {
      return text;
    },
  };
}

async function withEmptyTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-help-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runInProcess(args, cwd, { isTTY = false } = {}) {
  const out = createBufferStream();
  const err = createBufferStream({ isTTY, columns: 80 });
  const status = await runCli(args, { cwd, stdout: out, stderr: err, env: HELP_ENV });
  return { status, stdout: out.toString(), stderr: err.toString() };
}

function runSubprocess(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI_ENTRY, ...args], { cwd, encoding: 'utf8', env: HELP_ENV }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') return reject(err);
      resolve({ status: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('root help invocations (no args, --help, -h, help) exit 0 with usage on stdout and empty stderr', async () => {
  await withEmptyTempDir(async (dir) => {
    const subResults = await Promise.all([[], ['--help'], ['-h'], ['help']].map((args) => runSubprocess(args, dir)));
    for (const [idx, args] of [[], ['--help'], ['-h'], ['help']].entries()) {
      const sub = subResults[idx];
      assert.equal(sub.status, 0, `subprocess ${JSON.stringify(args)} failed: ${sub.stderr}`);
      assert.equal(sub.stderr, '');
      assert.match(sub.stdout, /Usage: gutendocs <command> \[options\]/);
      assert.doesNotMatch(sub.stdout, /^\s+(?:deploy|update-wordpress)\b/m);

      for (const cmd of SUBCOMMANDS) {
        const cmdLine = sub.stdout.split('\n').find((line) => new RegExp(`^\\s+${cmd.name}(?:\\s|$)`).test(line));
        assert.ok(cmdLine, `root help missing line for "${cmd.name}"`);
        if (cmd.hasQuiet) assert.match(cmdLine, /\[-q\|--quiet\]/);
        else assert.doesNotMatch(cmdLine, /--quiet/);
      }

      const inProc = await runInProcess(args, dir, { isTTY: true });
      assert.equal(inProc.status, 0);
      assert.equal(inProc.stderr, '');
      assert.equal(inProc.stdout, sub.stdout);
      assert.deepEqual(readdirSync(dir), [], 'root help must create zero files/dirs');
    }
  });
});

test('all eight subcommands support --help and -h from an empty directory with exit 0 and zero side effects', async () => {
  await withEmptyTempDir(async (dir) => {
    for (const cmd of SUBCOMMANDS) {
      for (const flag of ['--help', '-h']) {
        const res = await runInProcess([cmd.name, flag], dir, { isTTY: true });
        assert.equal(res.status, 0, `Expected exit 0 for "gutendocs ${cmd.name} ${flag}", stderr: ${res.stderr}`);
        assert.equal(res.stderr, '');
        assert.match(res.stdout, cmd.expectedUsage);
        assert.match(res.stdout, /-h, --help/);
        if (cmd.hasQuiet) assert.match(res.stdout, /-q, --quiet/);
        else assert.doesNotMatch(res.stdout, /--quiet/);
        assert.deepEqual(readdirSync(dir), []);
      }
    }

    const combinedCases = [
      { args: ['init', 'should-not-create-dir', '--help'], expected: SUBCOMMANDS[0].expectedUsage },
      { args: ['build', '--include-drafts', '-h'], expected: SUBCOMMANDS[4].expectedUsage },
      { args: ['serve', '--output', 'missing-dir', '-h'], expected: SUBCOMMANDS[5].expectedUsage },
      { args: ['scaffold', 'block', 'demo', '--help'], expected: SUBCOMMANDS[6].expectedUsage },
      { args: ['skill', 'install', '-h'], expected: SUBCOMMANDS[7].expectedUsage },
    ];
    for (const { args, expected } of combinedCases) {
      const res = await runInProcess(args, dir, { isTTY: true });
      assert.equal(res.status, 0);
      assert.equal(res.stderr, '');
      assert.match(res.stdout, expected);
      assert.deepEqual(readdirSync(dir), []);
    }

    // Parallel real-subprocess parity check across representative subcommand & combined help invocations
    const subSamples = [['init', '--help'], ['serve', '--help'], ['scaffold', '--help'], ['skill', '-h'], ['build', '--include-drafts', '-h']];
    const subResults = await Promise.all(subSamples.map((args) => runSubprocess(args, dir)));
    for (const [idx, args] of subSamples.entries()) {
      const inProc = await runInProcess(args, dir);
      assert.equal(subResults[idx].status, 0);
      assert.equal(subResults[idx].stderr, '');
      assert.equal(subResults[idx].stdout, inProc.stdout);
    }
    assert.deepEqual(readdirSync(dir), []);
  });
});

test('unknown options fail safely with exit 1 and zero side effects across all eight subcommands (including init)', async () => {
  await withEmptyTempDir(async (dir) => {
    for (const flag of ['--unknown-flag', '-x']) {
      const res = await runInProcess(['init', flag], dir);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /Error \[cli\]: Unknown option for "init"/);
      assert.match(res.stderr, /Fix: Usage: gutendocs init \[directory\]/);
      assert.deepEqual(readdirSync(dir), []);
    }

    for (const cmdName of ['edit', 'preview', 'check', 'build', 'serve', 'scaffold', 'skill']) {
      const res = await runInProcess([cmdName, '--unknown-flag'], dir);
      assert.equal(res.status, 1, `Expected exit 1 for "gutendocs ${cmdName} --unknown-flag"`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /Error \[cli\]:/);
      assert.deepEqual(readdirSync(dir), []);
    }

    for (const removedArgs of [
      ['deploy'],
      ['deploy', '--help'],
      ['deploy', '-h'],
      ['deploy', 'live'],
      ['update-wordpress'],
      ['update-wordpress', '--help'],
      ['update-wordpress', '-h'],
    ]) {
      const res = await runInProcess(removedArgs, dir);
      assert.equal(res.status, 1);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, new RegExp(`Unknown command "${removedArgs[0]}"`));
      assert.deepEqual(readdirSync(dir), []);
    }

    for (const cmdName of ['init', 'check', 'serve', 'scaffold', 'skill']) {
      for (const quietFlag of ['-q', '--quiet']) {
        const res = await runInProcess([cmdName, quietFlag], dir);
        assert.equal(res.status, 1);
        assert.equal(res.stdout, '');
        assert.match(res.stderr, /Error \[cli\]:/);
        assert.deepEqual(readdirSync(dir), []);
      }
    }

    // Parallel real-subprocess check verifying exit 1 + zero side effects via binary entrypoint
    const subFailures = [
      [['init', '--unknown-flag'], /Unknown option for "init"/],
      [['serve', '--unknown-flag'], /Error \[cli\]:/],
      [['deploy', '--help'], /Unknown command "deploy"/],
      [['scaffold', '-q'], /Error \[cli\]:/],
      [['skill', '--unknown-flag'], /Error \[cli\]:/],
    ];
    const subResults = await Promise.all(subFailures.map(([args]) => runSubprocess(args, dir)));
    for (const [idx, [args, pattern]] of subFailures.entries()) {
      assert.equal(subResults[idx].status, 1, `Expected subprocess exit 1 for ${JSON.stringify(args)}`);
      assert.equal(subResults[idx].stdout, '');
      assert.match(subResults[idx].stderr, pattern);
    }
    assert.deepEqual(readdirSync(dir), []);
  });
});
