// The closed box, and what the job "check" concludes from the tests in it. Needs Docker, which GitHub's machines have. The boxes
// in here have no Docker of their own, because that takes longer. docker.test.mjs is about that.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { containerArguments, makeHome, makeImage } from '../scripts/box.mjs';

const skip = spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0 && 'there is no Docker here';
if (skip && process.env.GITHUB_ACTIONS) throw new Error(skip); // or a green run would only look like a proof
const owner = { uid: process.getuid(), gid: process.getgid() };
let home;
let image;
let volumes;
let repo;
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
const write = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); writeFileSync(path.join(repo, name), text); } };

before(() => {
  if (skip) return;
  home = mkdtempSync(path.join(homedir(), '.sentry-to-pr-test-')); // in the home folder, like on GitHub's machines
  image = makeImage();
  volumes = makeHome(image, homedir(), owner, 'these tests');
});
after(() => {
  if (volumes) spawnSync('docker', ['volume', 'rm', ...volumes]);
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

const run = (command, minutes = 1) => spawnSync('docker', containerArguments({ image, command, cwd: repo, copy: repo, home: volumes[0], minutes, owner, env: process.env }), { encoding: 'utf8' });

test('has the programs of this machine', { skip }, () => {
  const { status, stdout, stderr } = run('node --version && git --version && echo ok > /tmp/x && cat /tmp/x');
  assert.equal(status, 0, stderr);
  assert.match(stdout, new RegExp(`^${process.version}`));
});

test('has no network, and cannot change anything but the repository', { skip }, () => {
  write({ 'a.txt': 'before' });
  for (const command of ['curl -sS -m 5 https://example.com', 'getent hosts example.com', 'touch /usr/x', 'sudo -n id', 'docker ps', 'ls /var/run/docker.sock']) {
    assert.notEqual(run(command).status, 0, command);
  }
  assert.equal(run('echo after > a.txt && echo new > b.txt').status, 0);
  assert.ok(existsSync(path.join(repo, 'b.txt')));
  const cache = `.cache-of-${path.basename(home)}`;
  assert.equal(run(`mkdir ~/${cache} && ls -d ~/${cache} && echo >> ~/.profile`).stdout, `${homedir()}/${cache}\n`, 'tools can write to their caches in the home folder');
  assert.ok(!existsSync(path.join(homedir(), cache)), 'but that is only a layer on top of it');
});

test('ends with the tests, or when their time is over', { skip }, () => {
  assert.equal(run('exit 3').status, 3);
  assert.equal(run(`bash -c 'sleep 1 & echo $! > /tmp/pid'; sleep 2; ! kill -0 "$(cat /tmp/pid)"`).status, 0, 'a service that has ended is gone');
  assert.equal(run('sleep 60', 0.02).status, 124);
});

const ALL_TESTS = 'shopt -s nullglob; for file in test/*.sh; do bash "$file"; done';

/** What check.mjs does after the installation. */
const JUDGE = `
  import { judge } from '${path.join(import.meta.dirname, '..', 'scripts')}/check.mjs';
  import { output } from '${path.join(import.meta.dirname, '..', 'scripts')}/common.mjs';
  import { runTests } from '${path.join(import.meta.dirname, '..', 'scripts')}/try.mjs';
  output(await judge(process.env.PATCH, process.env.TEST, (test, title, changes) => runTests(test, title, { ...changes, docker: false })));`;

/** Lets "the agent" work, and checks that on what would be the next machine. */
function check(agent, command = ALL_TESTS) {
  agent();
  git('add', '-A');
  writeFileSync(path.join(home, 'fix.patch'), git('diff', '--cached', '--binary'));
  git('reset', '-q', '--hard');
  const output = path.join(home, 'output');
  writeFileSync(output, '');
  const { status, stdout, stderr } = spawnSync('node', ['--input-type=module', '--eval', JUDGE], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: homedir(), RUNNER_TEMP: path.join(home, 'temp'), GITHUB_OUTPUT: output, PATCH: path.join(home, 'fix.patch'), TEST: command, MINUTES: '1' },
  });
  const result = Object.fromEntries([...readFileSync(output, 'utf8').matchAll(/^(\w+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [name, value]));
  return { status, log: stdout + stderr, result };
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
      const { status, log, result } = check(() => { for (const [file, text] of Object.entries(files)) { if (text === null) rmSync(path.join(repo, file)); else write({ [file]: text }); } }, command);
      assert.equal(status, 0, log);
      assert.deepEqual(result, expected);
      assert.deepEqual(readdirSync(path.join(home, 'temp')), [], 'no copy is left');
      assert.equal(git('status', '--porcelain', '--ignored'), '', 'and nothing of the patch ever reaches the repository itself');
    });
  }
  const labels = spawnSync('docker', ['volume', 'ls', '--format={{.Labels}}'], { encoding: 'utf8' }).stdout;
  assert.ok(labels.includes('these tests') && !labels.includes(home), 'and no layer of the home folder is left');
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
