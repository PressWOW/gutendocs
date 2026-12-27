import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../src/cli/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli', 'index.js');

const SUBCOMMANDS = [
  { name: 'init', hasQuiet: false, expectedUsage: /Usage: gutendocs init \[directory\]/ },
  {
    name: 'edit',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs edit \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/,
  },
  { name: 'check', hasQuiet: false, expectedUsage: /Usage: gutendocs check/ },
  {
    name: 'build',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs build \[--output <folder>\] \[--include-drafts\] \[-q\|--quiet\]/,
  },
  {
    name: 'preview',
    hasQuiet: true,
    expectedUsage: /Usage: gutendocs preview \[--host HOST\] \[--port N\] \[--no-open\] \[-q\|--quiet\]/,
  },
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

function runSubprocess(args, cwd) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LANG: 'en_US.UTF-8' },
  });
}

test('root help invocations (no args, --help, -h, help) exit 0 with usage on stdout and empty stderr', async () => {
  await withEmptyTempDir(async (dir) => {
    for (const args of [[], ['--help'], ['-h'], ['help']]) {
      const sub = runSubprocess(args, dir);
      assert.equal(sub.status, 0, `subprocess ${JSON.stringify(args)} failed: ${sub.stderr}`);
      assert.equal(sub.stderr, '', `subprocess ${JSON.stringify(args)} wrote to stderr`);
      assert.match(sub.stdout, /Usage: gutendocs <command> \[options\]/);
      assert.doesNotMatch(sub.stdout, /^\s+deploy\b/m, 'root help must not list retired deploy command');
      assert.doesNotMatch(sub.stdout, /^\s+update-wordpress\b/m, 'root help must not list removed update-wordpress command');
      for (const cmd of SUBCOMMANDS) {
        assert.match(sub.stdout, new RegExp(`\\b${cmd.name}\\b`));
        const cmdLine = sub.stdout
          .split('\n')
          .find((line) => new RegExp(`^\\s+${cmd.name}(?:\\s|$)`).test(line));
        assert.ok(cmdLine, `root help missing line for "${cmd.name}"`);
        if (cmd.hasQuiet) {
          assert.match(cmdLine, /\[-q\|--quiet\]/, `root help line for "${cmd.name}" must document [-q|--quiet]`);
        } else {
          assert.doesNotMatch(cmdLine, /--quiet/, `root help line for "${cmd.name}" must not document --quiet`);
        }
      }

      const out = createBufferStream();
      const err = createBufferStream({ isTTY: true, columns: 80 });
      const code = await runCli(args, {
        cwd: dir,
        stdout: out,
        stderr: err,
        env: { ...process.env, LANG: 'en_US.UTF-8' },
      });
      assert.equal(code, 0);
      assert.equal(err.toString(), '');
      assert.equal(out.toString(), sub.stdout);
      assert.deepEqual(readdirSync(dir), [], 'root help must create zero files/dirs');
    }
  });
});

test('all five subcommands support --help and -h from an empty directory with exit 0 and zero side effects', async () => {
  await withEmptyTempDir(async (dir) => {
    for (const cmd of SUBCOMMANDS) {
      for (const flag of ['--help', '-h']) {
        const sub = runSubprocess([cmd.name, flag], dir);
        assert.equal(
          sub.status,
          0,
          `Expected exit 0 for "gutendocs ${cmd.name} ${flag}", got ${sub.status} (stderr: ${sub.stderr})`,
        );
        assert.equal(
          sub.stderr,
          '',
          `Expected empty stderr for "gutendocs ${cmd.name} ${flag}", got: ${sub.stderr}`,
        );
        assert.match(sub.stdout, cmd.expectedUsage);
        assert.match(sub.stdout, /-h, --help/);
        if (cmd.hasQuiet) {
          assert.match(sub.stdout, /-q, --quiet/, `"${cmd.name}" help must document -q, --quiet`);
        } else {
          assert.doesNotMatch(sub.stdout, /--quiet/, `"${cmd.name}" help must not document --quiet`);
        }
        assert.deepEqual(
          readdirSync(dir),
          [],
          `"gutendocs ${cmd.name} ${flag}" must not create any files or folders`,
        );

        const out = createBufferStream();
        const err = createBufferStream({ isTTY: true, columns: 80 });
        const code = await runCli([cmd.name, flag], {
          cwd: dir,
          stdout: out,
          stderr: err,
          env: { ...process.env, LANG: 'en_US.UTF-8' },
        });
        assert.equal(code, 0);
        assert.equal(err.toString(), '', `"gutendocs ${cmd.name} ${flag}" must emit zero TTY stderr bytes`);
        assert.doesNotMatch(err.toString(), /\x1b/);
        assert.equal(out.toString(), sub.stdout);
        assert.deepEqual(readdirSync(dir), []);
      }
    }

    // Combined help invocations with extra arguments still exit 0 with zero side effects
    const combinedCases = [
      { args: ['init', 'should-not-create-dir', '--help'], expected: SUBCOMMANDS[0].expectedUsage },
      { args: ['build', '--include-drafts', '-h'], expected: SUBCOMMANDS[3].expectedUsage },
    ];
    for (const { args, expected } of combinedCases) {
      const sub = runSubprocess(args, dir);
      assert.equal(sub.status, 0, `Expected exit 0 for ${JSON.stringify(args)}, got ${sub.status}`);
      assert.equal(sub.stderr, '');
      assert.match(sub.stdout, expected);
      assert.deepEqual(readdirSync(dir), [], `${JSON.stringify(args)} must create zero files/folders`);

      const out = createBufferStream();
      const err = createBufferStream({ isTTY: true, columns: 80 });
      const code = await runCli(args, {
        cwd: dir,
        stdout: out,
        stderr: err,
        env: { ...process.env, LANG: 'en_US.UTF-8' },
      });
      assert.equal(code, 0);
      assert.equal(err.toString(), '');
      assert.equal(out.toString(), sub.stdout);
      assert.deepEqual(readdirSync(dir), []);
    }
  });
});

test('unknown options fail safely with exit 1 and zero side effects across all five subcommands (including init)', async () => {
  await withEmptyTempDir(async (dir) => {
    // Specifically verify `gutendocs init --unknown-flag` and `gutendocs init -x` create NO folders
    for (const flag of ['--unknown-flag', '-x']) {
      const sub = runSubprocess(['init', flag], dir);
      assert.equal(sub.status, 1, `Expected exit 1 for "gutendocs init ${flag}"`);
      assert.equal(sub.stdout, '');
      assert.match(sub.stderr, /Error \[cli\]: Unknown option for "init"/);
      assert.match(sub.stderr, /Fix: Usage: gutendocs init \[directory\]/);
      assert.deepEqual(
        readdirSync(dir),
        [],
        `"gutendocs init ${flag}" must not create a folder named "${flag}"`,
      );

      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['init', flag], { cwd: dir, stdout: out, stderr: err });
      assert.equal(code, 1);
      assert.equal(out.toString(), '');
      assert.match(err.toString(), /Unknown option for "init"/);
      assert.deepEqual(readdirSync(dir), []);
    }

    // All other subcommands also fail safely with exit 1 and zero side effects on unknown options
    for (const cmdName of ['edit', 'check', 'build', 'preview']) {
      const sub = runSubprocess([cmdName, '--unknown-flag'], dir);
      assert.equal(
        sub.status,
        1,
        `Expected exit 1 for "gutendocs ${cmdName} --unknown-flag", got ${sub.status} (stderr: ${sub.stderr})`,
      );
      assert.equal(sub.stdout, '');
      assert.match(sub.stderr, /Error \[cli\]:/);
      assert.deepEqual(readdirSync(dir), []);
    }

    // Removed deploy and update-wordpress commands fail via ordinary unknown-command handling even with --help or -h
    for (const removedArgs of [
      ['deploy'],
      ['deploy', '--help'],
      ['deploy', '-h'],
      ['deploy', 'live'],
      ['update-wordpress'],
      ['update-wordpress', '--help'],
      ['update-wordpress', '-h'],
    ]) {
      const sub = runSubprocess(removedArgs, dir);
      assert.equal(sub.status, 1, `Expected exit 1 for ${JSON.stringify(removedArgs)}`);
      assert.equal(sub.stdout, '');
      assert.match(sub.stderr, new RegExp(`Unknown command "${removedArgs[0]}"`));
      assert.deepEqual(readdirSync(dir), []);
    }

    // Quick commands reject -q and --quiet with exit 1 and zero side effects (no folder named -q/--quiet)
    for (const cmdName of ['init', 'check']) {
      for (const quietFlag of ['-q', '--quiet']) {
        const sub = runSubprocess([cmdName, quietFlag], dir);
        assert.equal(
          sub.status,
          1,
          `Expected exit 1 for "gutendocs ${cmdName} ${quietFlag}", got ${sub.status} (stderr: ${sub.stderr})`,
        );
        assert.equal(sub.stdout, '');
        assert.match(sub.stderr, /Error \[cli\]:/);
        assert.deepEqual(
          readdirSync(dir),
          [],
          `"gutendocs ${cmdName} ${quietFlag}" must create zero files or folders`,
        );
      }
    }
  });
});
