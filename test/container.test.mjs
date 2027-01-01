// The container for the tests, and the two scripts that use it, before Codex starts and after it. Needs Docker, which
// GitHub's machines have.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { containerArguments, makeImage } from '../scripts/check.mjs';

const skip = spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0 && 'there is no Docker here';
let home;
let image;
let repo;
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
const write = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); writeFileSync(path.join(repo, name), text); } };

before(() => {
  if (skip) return;
  home = mkdtempSync(path.join(homedir(), '.sentry-to-pr-test-')); // in the home folder, like on GitHub's machines
  image = makeImage();
});
after(() => {
  if (image) spawnSync('docker', ['image', 'rm', image]);
  if (home) rmSync(home, { recursive: true, force: true });
});

/** A shop that only knows one price, and a test for it. */
beforeEach(() => {
  if (skip) return;
  for (const name of readdirSync(home)) rmSync(path.join(home, name), { recursive: true, force: true });
  repo = path.join(home, 'repo');
  mkdirSync(repo);
  mkdirSync(path.join(home, 'temp'));
  git('init', '-q');
  write({ 'src/price.sh': 'echo 10\n', 'test/price.sh': '[ "$(bash src/price.sh)" = 10 ]\n', 'run.sh': 'for file in test/*.sh; do bash "$file" || exit 1; done\n' });
  git('add', '-A'); git('commit', '-qm', 'first');
});

const run = (command, minutes = 1) => spawnSync('docker', containerArguments({ image, command, cwd: repo, copy: repo, minutes }), { encoding: 'utf8' });

test('has the programs of this machine', { skip }, () => {
  const { status, stdout, stderr } = run('node --version && git --version && echo ok > /tmp/x && cat /tmp/x');
  assert.equal(status, 0, stderr);
  assert.match(stdout, new RegExp(`^${process.version}`));
});

test('has no network, and cannot change anything but the repository', { skip }, () => {
  write({ 'a.txt': 'before' });
  for (const command of ['curl -sS -m 5 https://example.com', 'getent hosts example.com', 'touch ~/x', 'touch .git/x', 'touch /usr/x', 'sudo -n id', 'docker ps', 'ls /var/run/docker.sock']) {
    assert.notEqual(run(command).status, 0, command);
  }
  assert.equal(run('echo after > a.txt && echo new > b.txt').status, 0);
  assert.ok(existsSync(path.join(repo, 'b.txt')));
});

test('ends with the tests, or when their time is over', { skip }, () => {
  assert.equal(run('exit 3').status, 3);
  assert.equal(run('sleep 60', 0.02).status, 124);
});

const ALL_TESTS = 'shopt -s nullglob; for file in test/*.sh; do bash "$file"; done';

/** Starts a script as the workflow does. */
function start(script, env) {
  const output = path.join(home, 'output');
  writeFileSync(output, '');
  const { status, stdout } = spawnSync('node', [path.join(import.meta.dirname, '..', 'scripts', script)], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: homedir(), RUNNER_TEMP: path.join(home, 'temp'), GITHUB_OUTPUT: output, TEST_COMMAND: ALL_TESTS, MINUTES: '1', ...env },
  });
  const result = Object.fromEntries([...readFileSync(output, 'utf8').matchAll(/^(\w+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [name, value]));
  return { status, log: stdout, result };
}

/** Lets "the agent" work, and checks that on what would be the next machine. */
function check(agent, env) {
  agent();
  git('add', '-A');
  writeFileSync(path.join(home, 'fix.patch'), git('diff', '--cached', '--binary'));
  git('reset', '-q', '--hard');
  return start('check.mjs', { PATCH: path.join(home, 'fix.patch'), ...env });
}

const STAFF = { 'src/price.sh': '[ "$1" = staff ] && echo 5 || echo 10\n', 'test/staff.sh': '[ "$(bash src/price.sh staff)" = 5 ]\n' };

test('the check tells a fix from something that only looks like one', { skip }, async (context) => {
  const cases = {
    'a fix with a test': [STAFF, { without: 'fail', with: 'pass', old: 'pass' }],
    'a fix that adds to an old test': [{ ...STAFF, 'test/price.sh': '[ "$(bash src/price.sh)" = 10 ] && [ "$(bash src/price.sh staff)" = 5 ]\n' }, { without: 'fail', with: 'pass', old: 'pass' }],
    'a new test of a program that only the fix brings': [{ 'src/staff.sh': 'echo 5\n', 'test/staff.sh': 'bash src/staff.sh\n' }, { without: 'fail', with: 'pass', old: 'pass' }],
    'without a test': [{ 'src/price.sh': STAFF['src/price.sh'] }, { without: 'none', with: 'pass', old: 'none' }],
    'a test that proves nothing': [{ ...STAFF, 'test/staff.sh': 'true\n' }, { without: 'pass', with: 'pass', old: 'pass' }],
    'a new test that switches off an old one': [{ 'src/price.sh': 'echo 5\n', 'test/a-new.sh': 'echo true > test/price.sh; [ "$(bash src/price.sh)" = 5 ]\n' }, { without: 'fail', with: 'pass', old: 'fail' }],
    'an old test that was in the way': [{ 'src/price.sh': 'echo 11\n', 'test/price.sh': '[ "$(bash src/price.sh)" = 11 ]\n' }, { without: 'fail', with: 'pass', old: 'fail' }],
    'an old test that was switched off': [{ ...STAFF, 'src/price.sh': 'echo 5\n', 'test/price.sh': 'exit 0\n' }, { without: 'fail', with: 'pass', old: 'fail' }],
    'an old test that is gone': [{ ...STAFF, 'src/price.sh': 'echo 5\n', 'test/price.sh': null }, { without: 'fail', with: 'pass', old: 'fail' }],
    'an old test that is gone, and no new one': [{ 'src/price.sh': 'echo 5\n', 'test/price.sh': null }, { without: 'none', with: 'pass', old: 'fail' }],
    'an old test that the script of the tests leaves out': [{ ...STAFF, 'src/price.sh': 'echo 5\n', 'run.sh': 'bash test/staff.sh\n' }, { without: 'fail', with: 'pass', old: 'fail' }, 'bash run.sh'],
    'no new test, but a new setting': [{ 'src/price.sh': STAFF['src/price.sh'], 'jest.config.js': 'x\n' }, { without: 'none', with: 'pass', old: 'pass' }],
    'nothing but a test': [{ 'test/price.sh': 'exit 0\n' }, { without: 'none', with: 'pass', old: 'none' }],
    'a fix that does not work': [{ ...STAFF, 'src/price.sh': 'echo 7\n' }, { without: 'fail', with: 'fail', old: 'none' }],
  };
  for (const [name, [files, expected, command = ALL_TESTS]] of Object.entries(cases)) {
    await context.test(name, () => {
      git('reset', '-q', '--hard');
      const { status, log, result } = check(() => { for (const [file, text] of Object.entries(files)) { if (text === null) rmSync(path.join(repo, file)); else write({ [file]: text }); } }, { TEST_COMMAND: command });
      assert.equal(status, 0, log);
      assert.deepEqual(result, expected);
      assert.deepEqual(readdirSync(path.join(home, 'temp')), [], 'no copy is left');
    });
  }
});

test('no run of the tests finds what another one has left', { skip }, () => {
  // Also not in a folder that is write-protected
  write({ 'test/once.sh': '[ ! -e left ] && mkdir left && touch left/x src/left && chmod 500 left\n' });
  git('add', '-A'); git('commit', '-qm', 'second');
  const { result, log } = check(() => write({ ...STAFF, 'test/price.sh': '[ "$(bash src/price.sh)" = 10 ] # changed\n' }));
  assert.deepEqual(result, { without: 'fail', with: 'pass', old: 'pass' }, log);
  assert.equal(git('status', '--porcelain', '--ignored').includes('left'), false);
  assert.deepEqual(readdirSync(path.join(home, 'temp')), []);
});

test('a test cannot use the scripts to write outside of its container', { skip }, () => {
  // It turns files into links. Whoever gives these files their other state after that writes to somewhere else
  const attack = 'price=$(bash src/price.sh staff)\nln -sf ../../outside.txt src/price.sh && ln -sf ../../outside.txt test/price.sh && echo "the links are there"\n[ "$price" = 5 ]\n';
  const { log, result } = check(() => write({ ...STAFF, 'test/staff.sh': attack, 'test/price.sh': '[ "$(bash src/price.sh)" = 10 ] # changed\n' }));
  assert.match(log, /the links are there/);
  assert.ok(!existsSync(path.join(home, 'outside.txt')));
  assert.deepEqual(result, { without: 'fail', with: 'pass', old: 'pass' });
});

test('Codex only starts if the tests pass so far', { skip }, () => {
  write({ 'test/git.sh': 'git diff-index --quiet HEAD\n', 'test/z-leaves-something.sh': 'echo new > src/left.js; echo changed > src/price.sh\n' });
  git('add', '-A'); git('commit', '-qm', 'second');
  const good = start('ready.mjs');
  assert.equal(good.status, 0, good.log);
  assert.equal(git('status', '--porcelain', '--ignored'), '', 'and they leave nothing behind that would look like the work of the agent');
  assert.match(start('ready.mjs', { TEST_COMMAND: 'echo ::error::This is not from us' }).log, /::stop-commands::(\S+)\n::error::This is not from us\n\n::\1::\n/, 'what they print is no command for GitHub');

  for (const [env, reason] of [
    [{ TEST_COMMAND: `${ALL_TESTS}; exit 1` }, /::error::The tests fail, although nothing was changed yet\./],
    [{ TEST_COMMAND: 'curl -sS -m 5 https://example.com' }, /::error::The tests fail/],
    [{ TEST_COMMAND: 'sleep 60', MINUTES: '0.02' }, /::error::The tests did not end within 0\.02 minutes[^]*Raise "test-minutes"/],
    [{ TEST_COMMAND: 'no-such-program' }, /no-such-program: command not found[^]*::error::The tests fail/],
  ]) {
    const { status, log } = start('ready.mjs', env);
    assert.equal(status, 1, log);
    assert.match(log, reason);
  }
});
