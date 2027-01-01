import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { apply, containerArguments, isTest, put } from '../scripts/check.mjs';
import { patchSince, tokensUsed } from '../scripts/pack.mjs';
import { changesIn, contentOf } from '../scripts/propose.mjs';
import { objection } from '../scripts/pull-request.mjs';

let home;
let repo;
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
const file = (name) => path.join(repo, name);
const write = (name, text) => { mkdirSync(path.dirname(file(name)), { recursive: true }); writeFileSync(file(name), text); };

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'sentry-to-pr-'));
  repo = path.join(home, 'repo');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  write('src/cart.js', 'one\ntwo\nthree\n');
  write('app/[id]/ä page.js', 'a\n');
  write('src/old.js', 'old\n');
  write('test/cart.test.js', 'test one\n');
  git('add', '-A'); git('commit', '-qm', 'first');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Lets "the agent" work, and gives back its patch and a repository in its first state. */
function workOf(agent, setup = () => {}) {
  setup();
  git('add', '--all');
  const before = git('write-tree');
  agent();
  const patch = path.join(home, 'fix.patch');
  writeFileSync(patch, patchSince(before, repo));
  git('reset', '-q', '--hard'); git('clean', '-qfdx');
  return patch;
}

test('a patch survives the way from one machine to the next', () => {
  const patch = workOf(() => {
    write('src/cart.js', 'one\n2\nthree\n');
    write('app/[id]/ä page.js', 'b\n');
    write('src/new file.js', 'new\r\nwith windows line ends\r\n');
    write('test/new.test.js', 'test two\n');
    rmSync(file('src/old.js'));
  });
  const changes = changesIn(patch, repo);
  assert.equal(objection(changes), null);
  assert.deepEqual(changes.map(({ path: name, status }) => `${status} ${name}`).sort(), ['A src/new file.js', 'A test/new.test.js', 'D src/old.js', 'M app/[id]/ä page.js', 'M src/cart.js']);
  const { additions, deletions } = contentOf(changes, repo);
  const text = Object.fromEntries(additions.map(({ path: name, contents }) => [name, Buffer.from(contents, 'base64').toString()]));
  assert.equal(text['src/cart.js'], 'one\n2\nthree\n');
  assert.equal(text['src/new file.js'], 'new\r\nwith windows line ends\r\n');
  assert.deepEqual(deletions, [{ path: 'src/old.js' }]);
  assert.equal(readFileSync(file('src/cart.js'), 'utf8'), 'one\ntwo\nthree\n', 'nothing of the patch is written to the disk');
  assert.ok(!existsSync(file('src/new file.js')));
});

test('what the setup changed is not part of the patch', () => {
  const patch = workOf(() => write('src/cart.js', 'one\n'), () => { write('generated.lock', 'x\n'); write('src/old.js', 'touched by the setup\n'); });
  assert.deepEqual(changesIn(patch, repo).map(({ path: name }) => name), ['src/cart.js']);
});

test('a file that was moved counts as one that went and one that came', () => {
  const patch = workOf(() => { write('src/moved.js', 'one\ntwo\nthree\n'); rmSync(file('src/cart.js')); });
  assert.deepEqual(changesIn(patch, repo).map(({ path: name, status }) => `${status} ${name}`).sort(), ['A src/moved.js', 'D src/cart.js']);
  assert.match(readFileSync(patch, 'utf8'), /^\+one$/m, 'the whole new file is in the patch, so its rules apply to all of it');
});

test('links, programs and binary files are seen for what they are', () => {
  const patch = workOf(() => {
    symlinkSync('/etc/passwd', file('src/link'));
    write('src/run.sh', '#!/bin/sh\n'); chmodSync(file('src/run.sh'), 0o755);
    writeFileSync(file('src/x.bin'), Buffer.from([0, 1, 2, 255]));
  });
  const changes = Object.fromEntries(changesIn(patch, repo).map((change) => [change.path, change]));
  assert.equal(changes['src/link'].mode, '120000');
  assert.equal(changes['src/run.sh'].mode, '100755');
  assert.equal(changes['src/x.bin'].added, null);
  for (const change of Object.values(changes)) assert.notEqual(objection([change]), null);
});

test('git refuses patches that leave the repository', () => {
  for (const target of ['../outside.txt', '.git/hooks/post-checkout', '/tmp/absolute.txt']) {
    const patch = path.join(home, 'evil.patch');
    writeFileSync(patch, `diff --git a/${target} b/${target}\nnew file mode 100644\n--- /dev/null\n+++ b/${target}\n@@ -0,0 +1 @@\n+evil\n`);
    assert.throws(() => changesIn(patch, repo), undefined, target);
    assert.throws(() => apply(patch, repo), undefined, target);
  }
  assert.ok(!existsSync(path.join(home, 'outside.txt')));
});

test('the check can take the fix out and leave its test in', () => {
  const patch = workOf(() => { write('src/cart.js', 'fixed\n'); write('src/helper.js', 'helper\n'); rmSync(file('src/old.js')); write('test/cart.test.js', 'test one\ntest two\n'); });
  execFileSync('touch', [file('src/cart.js')]); // a setup that touches files
  const changes = apply(patch, repo);
  put(changes, 'before');
  assert.equal(readFileSync(file('src/cart.js'), 'utf8'), 'one\ntwo\nthree\n');
  assert.ok(!existsSync(file('src/helper.js')) && existsSync(file('src/old.js')));
  assert.equal(readFileSync(file('test/cart.test.js'), 'utf8'), 'test one\ntest two\n');
  put(changes, 'after');
  assert.equal(readFileSync(file('src/cart.js'), 'utf8'), 'fixed\n');
  assert.ok(existsSync(file('src/helper.js')) && !existsSync(file('src/old.js')));
});

test('knows tests in many languages', () => {
  for (const name of ['test/a.js', 'src/__tests__/a.tsx', 'src/a.test.ts', 'a_test.go', 'tests/unit/test_cart.py', 'app/test_x.py', 'spec/models/cart_spec.rb', 'src/test/java/CartTest.java', 'CartTests.cs', 'tests/fixtures/a.json', 'conftest.py']) assert.ok(isTest(name), name);
  for (const name of ['src/cart.js', 'src/latest.ts', 'src/contest.py', 'src/attestation/a.go', 'docs/testing.md', 'src/Contest.java']) assert.ok(!isTest(name), name);
});

test('the tests run without network, and can only write to the repository', () => {
  const args = containerArguments('npm test; echo $HOME', '/home/runner/work/a/a', 10, { HOME: '/home/runner' });
  for (const needed of ['--network=none', '--read-only', '--cap-drop=ALL', '--volume=/home/runner/work/a/a/.git:/home/runner/work/a/a/.git:ro']) assert.ok(args.includes(needed), needed);
  assert.deepEqual(args.filter((arg) => arg.startsWith('--volume') && !arg.endsWith(':ro')), ['--volume=/home/runner/work/a/a:/home/runner/work/a/a']);
  assert.equal(args.at(-1), 'npm test; echo $HOME', 'one argument, so nothing outside of the container interprets it');
  const shell = args.slice(args.indexOf('/bin/bash'), -1);
  const ends = (command) => spawnSync(shell[0], [...shell.slice(1), command]).status;
  assert.deepEqual([ends('true\ntrue'), ends('false\ntrue'), ends('false | cat')], [0, 1, 1], 'one line that fails is enough');
});

test('the tests get what the setup prepared, but nothing that sounds like a secret', () => {
  const env = { PATH: '/bin', HOME: '/home/runner', DATABASE_URL: 'sqlite://x', JAVA_HOME: '/usr/lib/jvm/21', NPM_TOKEN: 'x', DB_SECRET: 'x', api_key: 'x', GITHUB_ENV: 'x', RUNNER_TEMP: 'x', ACTIONS_RUNTIME_URL: 'x', PATCH: 'x', TEST_COMMAND: 'x', TMPDIR: '/x', 'BASH_FUNC_x%%': '() { :; }' };
  const passed = containerArguments('true', '/repo', 10, env).filter((arg) => arg.startsWith('--env=')).map((arg) => arg.slice(6));
  assert.deepEqual(passed.sort(), ['CI=true', 'DATABASE_URL', 'HOME', 'JAVA_HOME', 'LANG=C.UTF-8', 'PATH'], 'names without a value, so it does not end up in the log');
});

test('adds up the tokens of the agent and its helpers', () => {
  const folder = path.join(home, 'codex', 'sessions', '2027', '01');
  mkdirSync(folder, { recursive: true });
  const count = (input, cached, output) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 5, output_tokens: output } } } });
  writeFileSync(path.join(folder, 'a.jsonl'), [count(100, 0, 10), count(300, 90, 20), '{"type":"token_count" broken'].join('\n'));
  writeFileSync(path.join(folder, 'b.jsonl'), count(1000, 900, 7));
  assert.deepEqual(tokensUsed(path.join(home, 'codex')), { input: 1300, cached: 990, written: 10, output: 27 });
  assert.equal(tokensUsed(path.join(home, 'nothing')), null);
});
