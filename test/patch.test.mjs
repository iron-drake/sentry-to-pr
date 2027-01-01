import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { containerArguments, copyTo, FILES } from '../scripts/box.mjs';
import { filesOf, isTest, patched, sortOut } from '../scripts/check.mjs';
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
  writeFileSync(patch, execFileSync('bash', ['-c', patchSince(before)], { cwd: repo })); // which the box does on a copy
  git('reset', '-q', '--hard'); git('clean', '-qfdx');
  return patch;
}

const BOX = { image: 'i', command: 'true', cwd: '/home/runner/work/a/a', copy: '/home/runner/work/_temp/x', home: 'layer', minutes: 10, owner: { uid: 1001, gid: 1001 }, env: { HOME: '/home/runner' } };

/** Runs a command in a copy of the repository as the box does, but without a container. */
function inCopy(copy, command, { files = {}, first = '' } = {}) {
  copyTo(copy, repo);
  mkdirSync(path.join(copy, FILES));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(copy, FILES, name), content);
  const args = containerArguments({ ...BOX, command, first });
  const [shell, ...others] = args.slice(args.lastIndexOf('/bin/bash'));
  return execFileSync(shell, others, { cwd: copy, stdio: 'pipe', encoding: 'utf8' });
}
const prepare = (copy, changes) => inCopy(copy, 'true', changes);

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

test('a copy does not make git see changes that nobody has made', () => {
  // A file with Windows line ends from before the rule for them. git leaves it alone until it compares it again
  write('src/Old.cs', 'one\r\n'); git('add', '-A'); git('commit', '-qm', 'second');
  write('.gitattributes', '*.cs text eol=crlf\n'); git('add', '.gitattributes'); git('commit', '-qm', 'third');
  const clone = path.join(home, 'clone');
  git('clone', '-q', repo, clone);
  repo = clone;
  // As if the checkout had taken a while. In the first second, git compares everything
  const later = () => utimesSync(file('.git/index'), Date.now() / 1000 + 60, Date.now() / 1000 + 60);
  later();
  const before = git('write-tree');
  later();
  assert.equal(git('--no-optional-locks', 'status', '--porcelain'), '', 'nothing has changed here');
  write('src/cart.js', 'fixed\n');
  const patch = inCopy(path.join(home, 'copy'), patchSince(before));
  assert.deepEqual([...patch.matchAll(/^diff --git a\/(\S+)/gm)].map(([, name]) => name), ['src/cart.js']);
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
    assert.throws(() => filesOf(patch, repo), undefined, target);
    assert.throws(() => prepare(path.join(home, 'copy'), patched(patch)), undefined, target);
    rmSync(path.join(home, 'copy'), { recursive: true });
  }
  assert.ok(!existsSync(path.join(home, 'outside.txt')));
});

test('the check can take back the fix and leave its test, or the other way round', () => {
  write('src/helper 1.js', 'one\n'); git('add', '-A'); git('commit', '-qm', 'second'); // "[1]" could also be read as a pattern
  const setup = () => { write('generated.js', 'by the setup\n'); write('src/helper 1.js', 'changed by the setup\n'); };
  const patch = workOf(() => {
    write('src/cart.js', 'fixed\n'); write('src/helper [1].js', 'helper\n'); write('app/[id]/ä page.js', 'b\n'); rmSync(file('src/old.js'));
    write('test/cart.test.js', 'test one\ntest two\n'); write('test/new.test.js', 'test three\n');
  }, setup);
  setup();
  execFileSync('touch', [file('src/cart.js')]); // a setup that touches files
  chmodSync(file('src/old.js'), 0o644);
  const before = git('status', '--porcelain');
  const { fix, tests } = sortOut(filesOf(patch, repo));
  const names = (list) => list.map(({ path: name, status }) => `${status} ${name}`).sort();
  assert.deepEqual([fix, tests].map(names), [['A src/helper [1].js', 'D src/old.js', 'M app/[id]/ä page.js', 'M src/cart.js'], ['A test/new.test.js', 'M test/cart.test.js']]);
  const copies = ['without', 'old'].map((name) => path.join(home, name));
  [fix, tests].forEach((without, index) => prepare(copies[index], patched(patch, without)));
  const read = (copy, name) => (existsSync(path.join(copy, name)) ? readFileSync(path.join(copy, name), 'utf8') : null);
  const state = (copy) => Object.fromEntries(['src/cart.js', 'src/helper [1].js', 'app/[id]/ä page.js', 'src/old.js', 'test/cart.test.js', 'test/new.test.js', 'generated.js', 'src/helper 1.js'].map((name) => [name, read(copy, name)]));
  const after = { 'src/cart.js': 'fixed\n', 'src/helper [1].js': 'helper\n', 'app/[id]/ä page.js': 'b\n', 'src/old.js': null, 'test/cart.test.js': 'test one\ntest two\n', 'test/new.test.js': 'test three\n', 'generated.js': 'by the setup\n', 'src/helper 1.js': 'changed by the setup\n' };
  assert.deepEqual(state(copies[0]), { ...after, 'src/cart.js': 'one\ntwo\nthree\n', 'src/helper [1].js': null, 'app/[id]/ä page.js': 'a\n', 'src/old.js': 'old\n' });
  assert.deepEqual(state(copies[1]), { ...after, 'test/cart.test.js': 'test one\n', 'test/new.test.js': null });
  assert.equal(git('status', '--porcelain'), before, 'the repository itself stays as it is');
  assert.equal(read(repo, 'src/cart.js'), 'one\ntwo\nthree\n');
});

test('a program that is taken back can still be started', () => {
  write('bin/run', 'one\n'); chmodSync(file('bin/run'), 0o755); git('add', '-A'); git('commit', '-qm', 'second');
  const patch = workOf(() => rmSync(file('bin/run')));
  prepare(path.join(home, 'copy'), patched(patch, filesOf(patch, repo)));
  assert.equal(statSync(path.join(home, 'copy', 'bin/run')).mode & 0o777 & ~0o022, 0o755);
});

test('knows tests in many languages', () => {
  for (const name of [
    'test/a.js', 'src/__tests__/a.tsx', 'src/a.test.ts', 'a_test.go', 'tests/unit/test_cart.py', 'app/test_x.py', 'spec/models/cart_spec.rb', 'src/test/java/CartTest.java', 'CartTests.cs', 'tests/fixtures/a.json', 'conftest.py',
    'test.js', 'shop/tests.py', 'src/cart/tests.rs', 'src/cart.tests.ts', 'test-cart.mjs', 'src/cart.spec.tsx', 'src/app.e2e-spec.ts', 'e2e/login.e2e.ts', 'src/__snapshots__/a.tsx.snap', 'src/__mocks__/db.ts', 'Shop.Tests/PricingShould.cs',
    'Tests/ShopTests/CartTests.swift', 'app/src/androidTest/java/A.kt', 'pkg/testdata/a.golden', 't/cart.t', 'features/cart.feature', 'cypress/support/commands.ts', 'cart_unittest.cc', 'jest.setup.js', 'src/setupTests.js', 'web/vitest.config.mts', 'ShopTests/Cart.swift', 'scripts/test.sh', 'bin/test', 'run-tests.sh', 'pytest.py', 'web-test-runner.config.mjs',
    'unit-tests/cart.mjs', 'integration_tests/cart.py', 'e2e-tests/login.ts', 'unittests/cart.cc', 'test-utils/render.tsx', 'testutil/db.go', 'src/integrationTest/kotlin/A.kt', 'src/testing/a.js', 'src/mocks/handlers.ts', 'src/__fixtures__/a.json', 'jest.unit.config.js', 'web/cart.cy.ts',
  ]) assert.ok(isTest(name), name);
  for (const name of ['src/cart.js', 'src/latest.ts', 'src/contest.py', 'src/attestation/a.go', 'docs/testing.md', 'src/Contest.java', 'app/testimonials.py', 'src/features/cart.ts', 'locales/messages.cy.json', 'app/speed-test/page.tsx', 'src/abTest/index.ts', 'app/test-drive/page.tsx', 'api/spec.yaml', 'src/setup.js', 'src/jest.ts', 'src/protest.js', 'lib/test.md', 'src/contests/vote.py', 'scripts/test-data-import.py', 'src/latest/a.js', 'manage.py']) assert.ok(!isTest(name), name);
});

test('tells the fix from the tests', () => {
  const sorted = (names, command) => Object.fromEntries(Object.entries(sortOut(names.map((name) => ({ path: name })), command)).map(([kind, files]) => [kind, files.map(({ path: name }) => name)]));
  assert.deepEqual(sorted(['src/a.js', 'test/a.js', 'jest.config.js']), { fix: ['src/a.js'], tests: ['test/a.js', 'jest.config.js'] });
  for (const command of ['bash scripts/check.sh', './scripts/check.sh --all', 'cd web && (sh "scripts/check.sh"; true)', 'RUN=scripts/check.sh make']) {
    assert.deepEqual(sorted(['scripts/check.sh', 'web/scripts/check.sh', 'src/a.js', 'scripts/recheck.sh'], command), { fix: ['src/a.js', 'scripts/recheck.sh'], tests: ['scripts/check.sh', 'web/scripts/check.sh'] }, command);
  }
  assert.deepEqual(sorted(['tools/check', 'tools/check.py'], './tools/check'), { fix: ['tools/check.py'], tests: ['tools/check'] });
  assert.deepEqual(sorted(['server.js', 'config/db', 'e2e/a.js'], 'docker compose up db & node server.js & node --test e2e/'), { fix: ['server.js', 'config/db'], tests: ['e2e/a.js'] }, 'the application itself is no test');
});

test('stops if there is no room for a copy, but not because of a file that it may not read', () => {
  write('secret', 'x\n'); chmodSync(file('secret'), 0o000);
  copyTo(path.join(home, 'copy'), repo);
  assert.ok(existsSync(path.join(home, 'copy', 'src/cart.js')));
  assert.throws(() => copyTo('/dev/full', file('src/cart.js')), /could not be copied for the tests: No space left on device/);
});

test('the tests run without network, and can only write to a copy of the repository', () => {
  const args = containerArguments({ ...BOX, command: 'npm test; echo $HOME', first: 'git apply x' });
  for (const needed of ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges']) assert.ok(args.includes(needed), needed);
  assert.deepEqual(args.filter((arg) => arg.startsWith('--volume') && !arg.endsWith(':ro')), ['--volume=layer:/home/runner', '--volume=/home/runner/work/_temp/x:/home/runner/work/a/a']);
  assert.deepEqual(args.slice(-2), ['npm test; echo $HOME', 'git apply x'], 'one argument each, so nothing outside of the container interprets them');
  const shell = args.slice(args.lastIndexOf('/bin/bash'), -2);
  const ends = (command, first = '') => spawnSync(shell[0], [...shell.slice(1), command, first]).status;
  assert.deepEqual([ends('true\ntrue'), ends('false\ntrue'), ends('false | cat')], [0, 1, 1], 'one line that fails is enough');
  assert.deepEqual([ends('exit 3', 'true'), ends('true', 'false && true')], [3, 121], 'and it is clear what has failed');
  for (const code of [121, 124, 125, 137]) assert.equal(ends(`exit ${code}`), 1, 'these mean something else out here');
});

test('the tests get the variables of the machine, but nothing of ours, and nothing that sounds like a secret', () => {
  const env = { PATH: '/bin', HOME: '/home/runner', DATABASE_URL: 'sqlite://x', JAVA_HOME: '/usr/lib/jvm/21', NPM_TOKEN: 'x', DB_SECRET: 'x', api_key: 'x', GITHUB_ENV: 'x', RUNNER_TEMP: 'x', ACTIONS_RUNTIME_URL: 'x', SUDO_USER: 'x', DOCKER_HOST: 'x', PATCH: 'x', SCRIPTS: 'x', TESTS: 'x', LOG: 'x', TMPDIR: '/x', 'BASH_FUNC_x%%': '() { :; }' };
  const passed = containerArguments({ ...BOX, env }).filter((arg) => arg.startsWith('--env=')).map((arg) => arg.slice(6));
  assert.deepEqual(passed.sort(), ['CI=true', 'DATABASE_URL=sqlite://x', 'HOME=/home/runner', 'JAVA_HOME=/usr/lib/jvm/21', 'LANG=C.UTF-8', 'PATH=/bin']);
});

test('with a Docker of its own, the box gets the network of that one and nothing else', () => {
  const [without, its] = [undefined, '/temp/docker'].map((docker) => containerArguments({ ...BOX, docker }));
  const added = its.filter((arg) => !without.includes(arg));
  assert.deepEqual(added.filter((arg) => !arg.startsWith('--env=')), ['--network=container:sentry-to-pr-docker', '--volume=/temp/docker/tmp:/tmp', '--volume=/temp/docker:/box:ro']);
  assert.ok(added.includes('--env=DOCKER_HOST=unix:///box/docker.sock'));
  assert.deepEqual(without.filter((arg) => !its.includes(arg)), ['--network=none', '--tmpfs=/tmp:exec,mode=1777'], 'and every other lock stays');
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
