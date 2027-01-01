// Runs the scripts of the jobs "collect" and "propose" as the workflow does, against stand-ins for Sentry and GitHub.

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
const issue = { id: '42', shortId: 'SHOP-1A', permalink: 'https://acme.sentry.io/issues/42/', status: 'unresolved', issueCategory: 'error', count: '14', userCount: 9, firstSeen: '2026-12-27T08:12:44Z', lastSeen: '2027-01-01T01:00:02Z', platform: 'node' };
const event = { platform: 'node', tags: [], entries: [{ type: 'exception', data: { values: [{ type: 'TypeError', value: 'x is undefined', stacktrace: { frames: [{ filename: '/srv/src/cart.js', absPath: '/srv/src/cart.js', lineNo: 1, function: 'total', inApp: true, context: [[1, 'x.y']] }] } }] } }] };

let server;
let home;
let answers; // "METHOD path" -> [status, body, headers], or a function of the body, the query and the address
let calls;

before(async () => {
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (part) => (body += part));
    request.on('end', () => {
      const name = `${request.method} ${request.url.replace(/\?.*/, '')}`;
      calls.push({ name, url: request.url, token: request.headers.authorization, body: body && JSON.parse(body) });
      const given = answers[name];
      const [status, value, headers] = typeof given === 'function' ? given(body && JSON.parse(body), new URL(request.url, 'http://x').searchParams, request.url) : (given ?? [404, { message: `nothing for ${name}` }]);
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(status === 204 ? '' : JSON.stringify(value));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());
beforeEach((context) => {
  calls = [];
  home = mkdtempSync(path.join(tmpdir(), 'sentry-to-pr-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
});

const address = () => `http://127.0.0.1:${server.address().port}`;

function run(script, env, cwd = home) {
  const file = path.join(home, `output-${script}`);
  writeFileSync(file, '');
  return new Promise((resolve) => {
    execFile('node', [path.join(ROOT, 'scripts', script)], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, GITHUB_OUTPUT: file, GITHUB_API_URL: address(), GITHUB_GRAPHQL_URL: `${address()}/graphql`, GITHUB_TOKEN: 'github', GITHUB_REPOSITORY: 'acme/shop', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '2', RETRY_MS: '1', ...env },
    }, (error, log) => {
      const output = Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^(\w+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [name, value]));
      resolve({ failed: Boolean(error), log, output });
    });
  });
}

// ---------------------------------------------------------------- collect

const HOUR = 3_600_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
/** `run` and `repo`: which run has left it, and whether that came from a fork */
const artifact = (name, { run = 4, repo = 1, ...more } = {}) => ({ name, created_at: ago(1), workflow_run: { id: run, head_repository_id: repo }, ...more });
const pullOf = (ref, more) => ({ head: { ref, repo: { id: 1 } }, base: { repo: { id: 1 } }, ...more });
/** GitHub gives out lists in pages. One entry is missing on the first one, which happens there, too. */
const paged = (entries, query) => {
  const size = Number(query.get('per_page'));
  const page = Number(query.get('page') ?? 1);
  return entries.slice((page - 1) * size, page * size).slice(page === 1 && entries.length > size ? 1 : 0);
};

/** `issues`: number -> [what is different about the issue, about its event]; an event can also be null. The search finds the higher numbers first. */
function world({ issues = { 42: [{}, {}] }, artifacts = [], pulls = [], ...more } = {}) {
  const known = {};
  for (const [id, [about, happened]] of Object.entries(issues)) {
    known[`GET /api/0/organizations/acme/issues/${id}/`] = [200, { ...issue, id, shortId: id === '42' ? 'SHOP-1A' : `SHOP-${id}`, ...about }];
    if (happened) known[`GET /api/0/organizations/acme/issues/${id}/events/recommended/`] = [200, { ...event, ...happened }];
  }
  return {
    ...known,
    'GET /api/0/organizations/acme/issues/': [200, Object.keys(issues).sort((a, b) => b - a).map((id) => ({ id, shortId: `SHOP-${id}` }))],
    'GET /repos/acme/shop': [200, { id: 1, private: true, default_branch: 'main', owner: { login: 'acme' } }],
    'GET /repos/acme/shop/commits/main': [200, { sha: 'abc123' }],
    'GET /repos/acme/shop/git/trees/abc123': [200, { truncated: false, tree: [{ type: 'blob', path: 'src/cart.js' }, { type: 'tree', path: 'src' }] }],
    'GET /repos/acme/shop/pulls': (_, query) =>
      [200, paged(pulls.filter(({ head, state = 'open' }) => (query.get('state') === 'all' || state === 'open') && (!query.get('head') || query.get('head') === `acme:${head.ref}`)), query)],
    'GET /repos/acme/shop/actions/artifacts': (_, query) => {
      const found = artifacts.filter(({ name }) => name === query.get('name'));
      return [200, { total_count: found.length, artifacts: paged(found, query) }];
    },
    ...more,
  };
}
const collect = (env) => run('collect.mjs', { ISSUE: '42', SENTRY_URL: address(), SENTRY_ORG: 'acme', SENTRY_TOKEN: 'sentry', TEST_COMMAND: 'npm test', PER_DAY: '10', OUT: path.join(home, 'brief'), ...env });
const crash = (type, value, file = '/srv/src/cart.js') => ({ entries: [{ type: 'exception', data: { values: [{ type, value, stacktrace: { frames: [{ filename: file, absPath: file, lineNo: 1, function: 'f', inApp: true }] } }] } }] });

test('collect writes everything that the other jobs need', async () => {
  answers = world();
  const { failed, output, log } = await collect();
  assert.equal(failed, false, log);
  assert.deepEqual({ ...output, red: '' }, { go: 'true', id: '42', sha: 'abc123', red: '' });
  for (const name of ['prompt.md', 'issue.json', 'answer.schema.json', 'codex.toml', 'scripts/ready.mjs', 'scripts/pack.mjs', 'scripts/check.mjs', 'scripts/propose.mjs', 'scripts/common.mjs']) assert.ok(existsSync(path.join(home, 'brief', name)), name);
  const prompt = readFileSync(path.join(home, 'brief', 'prompt.md'), 'utf8');
  assert.match(prompt, /Run the tests with `unset \$\(compgen -e \| grep -i proxy\); npm test`\. They have to pass/);
  assert.match(prompt, /"file": "src\/cart\.js"/);
  assert.match(prompt, /the tests as they are now run against your fix, too/);
  assert.ok(!prompt.includes('{{'));
  await collect({ TEST_COMMAND: '' });
  assert.match(readFileSync(path.join(home, 'brief', 'prompt.md'), 'utf8'), /There is no command for tests here(?![^]*run against your fix)/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, 'brief', 'issue.json'), 'utf8')), { id: '42', shortId: 'SHOP-1A', url: issue.permalink, count: '14', userCount: 9, firstSeen: issue.firstSeen, branch: 'sentry-to-pr/shop-1a', base: 'main' });
  assert.deepEqual([...new Set(calls.filter(({ name }) => name.includes('/api/0/')).map(({ token }) => token))], ['Bearer sentry']);
  assert.deepEqual([...new Set(calls.filter(({ name }) => name.includes('/repos/')).map(({ token }) => token))], ['Bearer github'], 'each side only gets its own token');
  assert.ok(calls.every(({ name }) => name.startsWith('GET ')), 'and nothing is changed');
});

test('collect stops without an error when there is nothing to do', async (context) => {
  const cases = {
    'tried before': [{ artifacts: [artifact('sentry-42', { created_at: ago(500) })] }, /tried before/],
    'a run that first cost nothing, and then did': [{ artifacts: [artifact('sentry-42', { created_at: ago(1) }), artifact('sentry-free', { created_at: ago(2) })] }, /tried before/],
    'an attempt that somebody else could not begin': [{ artifacts: [artifact('sentry-42'), artifact('sentry-free', { run: 3 })] }, /tried before/],
    'a pull request that somebody closed': [{ pulls: [pullOf('sentry-to-pr/shop-1a', { state: 'closed', html_url: 'https://github.com/acme/shop/pull/3' })] }, /pull\/3/],
    'an issue that outlived its events': [{ issues: { 42: [{}, null] } }, /no event of it any more/],
  };
  for (const [name, [more, reason]] of Object.entries(cases)) {
    await context.test(name, async () => {
      answers = world(more);
      const { failed, output, log } = await collect();
      assert.equal(failed, false, log);
      assert.deepEqual(output, { go: 'false' });
      assert.match(log, reason);
      assert.ok(!existsSync(path.join(home, 'brief')));
    });
  }
});

test('collect tries again what was not really tried', async (context) => {
  const cases = {
    'an attempt in which Codex could not begin': { artifacts: [artifact('sentry-42', { created_at: ago(3) }), artifact('sentry-free', { created_at: ago(2.9) })] },
    'the same run, started again': { artifacts: [artifact('sentry-attempt', { run: 5 }), artifact('sentry-42', { run: 5 })] },
    'a file by somebody who only has a fork': { artifacts: [artifact('sentry-42', { repo: 2 })] },
    'everything with "force"': { force: true, artifacts: [artifact('sentry-42')], issues: { 42: [{ status: 'resolved' }, {}] } },
  };
  for (const [name, { force = false, ...more }] of Object.entries(cases)) {
    await context.test(name, async () => {
      answers = world(more);
      assert.equal((await collect({ FORCE: String(force) })).output.go, 'true');
    });
  }
});

test('collect looks for the next issue itself, and passes over those that are not worth it', async () => {
  answers = world({
    issues: { 42: [{}, {}], 50: [{}, {}], 60: [{}, crash('Error', 'connect ECONNREFUSED 10.0.0.1:443')], 70: [{}, crash('TypeError', 'x', '/extension/content.js')], 80: [{}, null], 90: [{}, {}] },
    artifacts: [artifact('sentry-90')],
  });
  const { failed, output, log } = await collect({ ISSUE: '', SENTRY_PROJECT: 'storefront', SENTRY_ENVIRONMENT: 'production', SEARCH: 'is:unresolved age:-7d' });
  assert.equal(failed, false, log);
  assert.equal(output.id, '50', 'the first one that is left');
  const query = new URL(calls.find(({ name }) => name === 'GET /api/0/organizations/acme/issues/').url, 'http://sentry').searchParams;
  assert.deepEqual(Object.fromEntries(query), { project: 'storefront', environment: 'production', query: 'is:unresolved age:-7d', sort: 'user', limit: '100' });
  assert.ok(!calls.some(({ name }) => /issues\/(?:90|42)\//.test(name)), 'it does not read what it does not need');
});

test('collect ends quietly when it finds nothing', async () => {
  answers = world({ issues: { 60: [{}, crash('Error', 'read ETIMEDOUT')] } });
  let result = await collect(alone);
  assert.deepEqual([result.failed, result.output], [false, { go: 'false' }]);
  assert.match(result.log, /SHOP-60: This looks like an outage/);
  answers = world({ issues: {} });
  result = await collect(alone);
  assert.deepEqual([result.failed, result.output], [false, { go: 'false' }]);
  assert.match(result.log, /no issue that fits the search\. Project: storefront, environment: all\./);
  assert.ok((await collect({ ISSUE: '' })).failed, 'without a project there is nothing to search');
});

test('collect stops at both limits, also in a busy repository', async (context) => {
  const foreign = Array.from({ length: 230 }, (_, index) => pullOf(`renovate/${index}`));
  const cases = {
    'per-day': [{ artifacts: Array.from({ length: 10 }, (_, run) => artifact('sentry-attempt', { created_at: ago(20), run: 10 + run })) }, /10 attempts in the last 24 hours/],
    'max-open': [{ pulls: [...foreign, ...Array.from({ length: 5 }, (_, index) => pullOf(`sentry-to-pr/shop-${index}`))] }, /5 pull requests of sentry-to-pr are still open/],
  };
  for (const [name, [more, reason]] of Object.entries(cases)) {
    await context.test(name, async () => {
      answers = world(more);
      const asked = await collect({ FORCE: 'true' });
      assert.match(asked.log, reason);
      assert.ok(asked.failed, 'red, because somebody waits for this issue');
      calls = [];
      const quiet = await collect(alone);
      assert.match(quiet.log, reason);
      assert.equal(quiet.failed, false, 'nobody waits for anything here');
      assert.deepEqual([asked.output, quiet.output], [{ go: 'false' }, { go: 'false' }]);
      assert.ok(!calls.some(({ name: call }) => call.includes('/api/0/')), 'and Sentry is not even asked');
    });
  }
});

test('collect does not count attempts that cost nothing', async () => {
  const runs = Array.from({ length: 12 }, (_, index) => 20 + index);
  answers = world({ artifacts: runs.flatMap((run) => [artifact('sentry-attempt', { run, created_at: ago(5) }), ...(run < 24 ? [artifact('sentry-free', { run, created_at: ago(4.9) })] : [])]) });
  assert.equal((await collect()).output.go, 'true', '12 starts, and 8 of them were paid');
  assert.match((await collect({ PER_DAY: '8' })).log, /There were 8 attempts/);
});

const alone = { ISSUE: '', SENTRY_PROJECT: 'storefront', SEARCH: 'is:unresolved' };

test('collect lets the others pass when Codex cannot begin with one issue', async () => {
  const starts = (hours) => hours.flatMap((hour, index) => [artifact('sentry-90', { run: 30 + index, created_at: ago(hour) }), artifact('sentry-free', { run: 30 + index, created_at: ago(hour - 0.1) })]);
  const issues = { 42: [{}, {}], 90: [{}, {}] };
  answers = world({ issues, artifacts: starts([3, 2, 1]) });
  assert.equal((await collect(alone)).output.id, '42');
  assert.equal((await collect({ ISSUE: '90' })).output.id, '90', 'but somebody can still start it');
  answers = world({ issues, artifacts: starts([30, 2, 1]) });
  assert.equal((await collect(alone)).output.id, '90', 'and the next day it gets its turn again');
});

test('collect does not try again and again to get tests to pass that fail by themselves', async (context) => {
  const shop = { SENTRY_PROJECT: 'storefront', SETUP: 'npm ci' };
  answers = world();
  const nameFor = async (env) => (await collect({ ...shop, ...env })).output.red;
  const red = await nameFor({});
  assert.match(red, /^sentry-red-[0-9a-f]{16}$/);
  assert.equal(await nameFor({}), red);
  for (const other of [{ SENTRY_PROJECT: 'billing' }, { SETUP: 'npm ci --prefix web' }, { TEST_COMMAND: 'npm run unit' }, { MINUTES: '30' }]) assert.notEqual(await nameFor(other), red, 'says nothing about this one');
  answers = world({ 'GET /repos/acme/shop/commits/main': [200, { sha: 'def456' }], 'GET /repos/acme/shop/git/trees/def456': [200, { truncated: false, tree: [{ type: 'blob', path: 'src/cart.js' }] }] });
  assert.notEqual(await nameFor({}), red, 'another commit, another chance');

  const failed = (hours, more) => hours.map((hour, index) => artifact(red, { run: 50 + index, created_at: ago(hour), ...more }));
  const cases = {
    'three times within a day': [failed([3, 2, 1]), false],
    'only twice': [failed([2, 1]), true],
    'the next day': [failed([30, 2, 1]), true],
    'one of them is this run, started again': [[...failed([3, 2]), artifact(red, { run: 5 })], true],
    'a fork claims it': [failed([3, 2, 1], { repo: 2 }), true],
  };
  for (const [name, [artifacts, go]] of Object.entries(cases)) {
    await context.test(name, async () => {
      answers = world({ artifacts });
      calls = [];
      const quiet = await collect({ ...alone, ...shop });
      assert.deepEqual([quiet.failed, quiet.output.go], [false, String(go)], quiet.log);
      assert.equal(/failed three times within 24 hours/.test(quiet.log), !go);
      assert.equal(calls.some(({ name: call }) => call.includes('/api/0/')), go, 'Sentry is not even asked');
      const asked = await collect(shop);
      assert.deepEqual([asked.failed, asked.output.go], [!go, String(go)], 'the relay can start many at once, so this holds for them, too');
      assert.equal((await collect({ ...shop, FORCE: 'true' })).output.go, 'true', 'but a person can insist');
    });
  }
});

test('collect does not accept more minutes than the jobs have', async () => {
  answers = world();
  assert.equal((await collect({ MINUTES: '50' })).failed, false);
  const { failed, log } = await collect({ MINUTES: '51' });
  assert.ok(failed && /"test-minutes" can be 50 at most/.test(log));
});

test('collect goes on when one issue is odd, but not for long', async (context) => {
  const event = (id) => `GET /api/0/organizations/acme/issues/${id}/events/recommended/`;
  const issues = { 42: [{}, {}], 87: [{}, {}], 88: [{}, {}], 89: [{}, {}], 90: [{}, {}] };
  const broken = [500, { detail: 'Failed to load event' }];
  await context.test('Sentry cannot load an event, and another issue has no name', async () => {
    answers = world({ issues: { 42: [{}, {}], 89: [{ shortId: null }, {}], 90: [{}, {}] }, [event(90)]: broken });
    const { failed, output, log } = await collect(alone);
    assert.deepEqual([failed, output.id], [false, '42'], log);
  });
  await context.test('nothing works', async () => {
    answers = world({ issues, [event(90)]: broken, [event(89)]: broken, [event(88)]: broken, [event(87)]: broken });
    assert.ok((await collect(alone)).failed);
  });
  await context.test('the token has no access', async () => {
    answers = world({ issues, [event(90)]: [403, {}] });
    const { failed, log } = await collect(alone);
    assert.ok(failed && /Issue & Event: Read/.test(log));
  });
  await context.test('somebody asked for this issue', async () => {
    answers = world({ issues, [event(90)]: broken });
    assert.ok((await collect({ ISSUE: '90' })).failed);
  });
});

test('collect reads further when the first hundred are not worth it', async () => {
  const list = 'GET /api/0/organizations/acme/issues/';
  const hundred = (page) => Array.from({ length: 100 }, (_, index) => ({ id: String(1000 * page + index), shortId: `SHOP-${page}-${index}` }));
  const pages = (count, last) => (_, query) => {
    const page = Number(query.get('cursor')?.split(':')[1] ?? 0) / 100 + 1;
    const link = `<https://sentry.io/x>; rel="previous"; results="false"; cursor="0:0:1", <https://sentry.io/y>; rel="next"; results="${page < count}"; cursor="0:${page * 100}:0"`;
    return [200, page === count ? last : hundred(page), { link }];
  };
  const artifacts = [1, 2, 3].flatMap(hundred).map(({ id }) => artifact(`sentry-${id}`));
  answers = world({ artifacts, [list]: pages(3, [{ id: '42', shortId: 'SHOP-1A' }]) });
  assert.equal((await collect(alone)).output.id, '42');
  assert.ok(calls.length < 230, `one request for each issue that was tried, not two: ${calls.length}`);
  answers = world({ artifacts, [list]: pages(4, [{ id: '42', shortId: 'SHOP-1A' }]) });
  const { output, log } = await collect(alone);
  assert.equal(output.go, 'false');
  assert.match(log, /only looks at 300/);
});

test('collect ignores "force" when it looks by itself', async () => {
  answers = world({ artifacts: [artifact('sentry-42')] });
  assert.equal((await collect({ ...alone, FORCE: 'true' })).output.go, 'false');
});

test('collect says no in a public repository, unless that is wanted', async () => {
  answers = world({ 'GET /repos/acme/shop': [200, { id: 1, private: false, default_branch: 'main', owner: { login: 'acme' } }] });
  const { failed, log } = await collect();
  assert.ok(failed && /public/.test(log));
  assert.ok(!calls.some(({ name }) => name.includes('/api/0/')));
  assert.equal((await collect({ ALLOW_PUBLIC: 'true' })).output.go, 'true');
});

test('collect explains what is wrong with the token', async () => {
  for (const [status, hint] of [[401, /does not know this token/], [403, /Issue & Event: Read/], [404, /de\.sentry\.io/]]) {
    answers = world({ 'GET /api/0/organizations/acme/issues/42/': [status, { detail: 'no' }] });
    const { failed, log } = await collect();
    assert.ok(failed && hint.test(log) && log.startsWith('::error::'), log);
  }
  answers = world({ 'GET /api/0/organizations/acme/issues/': [404, { detail: 'no' }] });
  assert.match((await collect({ ISSUE: '', SENTRY_PROJECT: 'storefront' })).log, /Is the "sentry-environment" right/);
});

test('collect waits when Sentry is busy', async () => {
  let turn = 0;
  answers = world({ 'GET /api/0/organizations/acme/issues/42/': () => ((turn += 1) < 3 ? [429, {}] : [200, issue]) });
  assert.equal((await collect()).output.go, 'true');
  assert.equal(turn, 3);
});

// ---------------------------------------------------------------- pack

test('pack knows whether an attempt has cost something', async () => {
  const codex = path.join(home, 'codex');
  execFileSync('git', ['init', '-q', home]);
  const before = execFileSync('git', ['write-tree'], { cwd: home, encoding: 'utf8' }).trim();
  const pack = (env) => run('pack.mjs', { BEFORE: before, CODEX_HOME: codex, MODEL: 'gpt-6.2-sol', OUT: path.join(home, 'work'), ...env });
  assert.equal((await pack({ CODEX: 'failure' })).output.paid, 'false', 'the key had reached its limit');
  assert.equal((await pack({ CODEX: 'success', ANSWER: '{}' })).output.paid, 'true');
  mkdirSync(path.join(codex, 'sessions'), { recursive: true });
  writeFileSync(path.join(codex, 'sessions', 'a.jsonl'), JSON.stringify({ payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, output_tokens: 10 } } } }));
  assert.equal((await pack({ CODEX: 'failure' })).output.paid, 'true', 'it took too long, or broke off');
  execFileSync('git', ['init', '-q', path.join(home, 'left-by-a-test')]);
  const { failed, output, log } = await pack({ CODEX: 'success', ANSWER: '{}' });
  assert.ok(failed && /could not be read/.test(log), 'git cannot add a repository without a commit');
  assert.equal(output.paid, 'true', 'but it is known that this was paid');
});

// ---------------------------------------------------------------- propose

const good = { fixed: true, title: 'Guard against an empty cart', cause: 'x is undefined', change: 'It returns early', doubts: '' };
const accepting = () => ({
  'POST /repos/acme/shop/git/refs': [201, {}],
  'POST /graphql': [200, { data: { createCommitOnBranch: { commit: { oid: 'def456' } } } }],
  'POST /repos/acme/shop/pulls': [201, { html_url: 'https://github.com/acme/shop/pull/7' }],
  'DELETE /repos/acme/shop/git/refs/heads/sentry-to-pr/shop-1a': [204],
});

/** `change`: what the agent did in the repository. */
function propose({ answer = good, tests = false, change = (repo) => writeFileSync(path.join(repo, 'src/cart.js'), 'fixed\n'), ...env } = {}) {
  const repo = path.join(home, 'repo');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  git('init', '-q'); writeFileSync(path.join(repo, 'src/cart.js'), 'broken\n');
  if (tests) { mkdirSync(path.join(repo, 'test')); writeFileSync(path.join(repo, 'test/cart.test.js'), 'a test\n'); }
  git('add', '-A'); git('commit', '-qm', 'x');
  change(repo);
  git('add', '-A');
  const [brief, work] = ['brief', 'work'].map((name) => path.join(home, name));
  mkdirSync(brief); mkdirSync(work);
  writeFileSync(path.join(work, 'fix.patch'), git('diff', '--cached', '--binary'));
  answers['GET /repos/acme/shop/commits/main'] ??= [200, { sha: String(git('rev-parse', 'HEAD')).trim() }]; // nobody has pushed
  git('reset', '-q', '--hard');
  writeFileSync(path.join(work, 'answer.json'), typeof answer === 'string' ? answer : JSON.stringify(answer));
  writeFileSync(path.join(work, 'usage.json'), JSON.stringify({ model: 'gpt-6.2-sol', tokens: { input: 400000, cached: 300000, written: 0, output: 10000 } }));
  writeFileSync(path.join(brief, 'issue.json'), JSON.stringify({ id: '42', shortId: 'SHOP-1A', url: issue.permalink, count: '14', userCount: 9, firstSeen: issue.firstSeen, branch: 'sentry-to-pr/shop-1a', base: 'main' }));
  return run('propose.mjs', { BRIEF: brief, WORK: work, CHECK: 'success', WITHOUT: 'fail', WITH: 'pass', OLD: 'pass', ...env }, repo);
}
const body = (name) => calls.find((call) => call.name === name)?.body;

test('propose opens a draft with the fix in one commit', async () => {
  answers = accepting();
  const { failed, output, log } = await propose();
  assert.equal(failed, false, log);
  assert.equal(output.url, 'https://github.com/acme/shop/pull/7');
  assert.deepEqual(calls.map(({ name }) => name), ['GET /repos/acme/shop/commits/main', 'POST /repos/acme/shop/git/refs', 'POST /graphql', 'POST /repos/acme/shop/pulls']);
  const { input } = body('POST /graphql').variables;
  assert.deepEqual(input.fileChanges, { additions: [{ path: 'src/cart.js', contents: Buffer.from('fixed\n').toString('base64') }], deletions: [] });
  assert.equal(input.branch.branchName, 'sentry-to-pr/shop-1a');
  const pull = body('POST /repos/acme/shop/pulls');
  assert.equal(pull.draft, true);
  assert.equal(pull.title, 'Guard against an empty cart (SHOP-1A)');
  assert.match(pull.body, /^Fixes SHOP-1A[\s\S]*about \$0\.33/);
});

test('propose writes nothing when there is a reason against it', async (context) => {
  const cases = {
    'the agent gave up': [{ answer: { ...good, fixed: false, cause: 'A service was down.' } }, /gave up\. A service was down/],
    'an answer that is no JSON': [{ answer: 'I did it!' }, /gave up/],
    'nothing changed': [{ change: () => {} }, /changed nothing/],
    'the tests fail with the fix': [{ WITH: 'fail' }, /do not pass/],
    'a forbidden file': [{ change: (repo) => writeFileSync(path.join(repo, 'package.json'), '{}') }, /only people may change: `package\.json`/],
    'a result that got lost': [{ WITHOUT: '', WITH: '', OLD: '' }, /their result got lost/],
    'only the result of the old tests got lost': [{ OLD: '' }, /their result got lost/],
    'a test that is gone': [{ tests: true, change: (repo) => { writeFileSync(path.join(repo, 'src/cart.js'), 'fixed\n'); rmSync(path.join(repo, 'test/cart.test.js')); } }, /deletes tests, or files that belong to them: `test\/cart\.test\.js`/],
    'a copy of this project': [{ COPIED: 'true', change: (repo) => writeFileSync(path.join(repo, 'codex.toml'), 'x') }, /only people may change: `codex\.toml`/],
    'the scripts in a copy of this project': [{ COPIED: 'true', change: (repo) => { mkdirSync(path.join(repo, 'scripts')); writeFileSync(path.join(repo, 'scripts/propose.mjs'), 'x'); } }, /only people may change: `scripts\/propose\.mjs`/],
    'a file that this project protects': [{ PROTECT: '^docs/\n^src/cart', change: (repo) => writeFileSync(path.join(repo, 'src/cart.js'), 'x') }, /only people/],
  };
  for (const [name, [options, reason]] of Object.entries(cases)) {
    await context.test(name, async () => {
      calls = [];
      answers = accepting();
      for (const folder of ['repo', 'brief', 'work']) rmSync(path.join(home, folder), { recursive: true, force: true });
      const { failed, log, output } = await propose(options);
      assert.equal(failed, false, log);
      assert.match(log, reason);
      assert.equal(output.url, '');
      assert.deepEqual(calls, []);
    });
  }
});

test('propose makes an ordinary pull request where drafts are not possible', async () => {
  answers = { ...accepting(), 'POST /repos/acme/shop/pulls': (pull) => (pull.draft ? [422, { message: 'Draft pull requests are not supported in this repository.' }] : [201, { html_url: 'https://github.com/acme/shop/pull/8' }]) };
  assert.equal((await propose()).output.url, 'https://github.com/acme/shop/pull/8');
  assert.match(calls.at(-1).body.title, /^\[Draft\]/);
});

test('propose explains the missing setting, and leaves no branch behind', async () => {
  answers = { ...accepting(), 'POST /repos/acme/shop/pulls': [403, { message: 'GitHub Actions is not permitted to create or approve pull requests.' }] };
  const { failed, log } = await propose();
  assert.ok(failed);
  assert.match(log, /Settings > Actions > General/);
  assert.equal(calls.at(-1).name, 'DELETE /repos/acme/shop/git/refs/heads/sentry-to-pr/shop-1a');
});

test('propose leaves no branch behind either if GitHub does not take the commit', async () => {
  answers = { ...accepting(), 'POST /graphql': [200, { errors: [{ message: 'A path was requested for deletion which does not exist' }] }] };
  const { failed, log } = await propose();
  assert.ok(failed);
  assert.match(log, /GitHub did not take the commit: A path was requested/);
  assert.deepEqual(calls.slice(1).map(({ name }) => name), ['POST /repos/acme/shop/git/refs', 'POST /graphql', 'DELETE /repos/acme/shop/git/refs/heads/sentry-to-pr/shop-1a']);
});

test('propose uses another branch if there is one already', async () => {
  answers = { ...accepting(), 'POST /repos/acme/shop/git/refs': ({ ref }) => (ref.endsWith('-5-2') ? [201, {}] : [422, { message: 'Reference already exists' }]) };
  await propose();
  assert.equal(body('POST /repos/acme/shop/pulls').head, 'sentry-to-pr/shop-1a-5-2', 'the run and its second attempt');
});

test('propose passes on why GitHub does not want the branch', async () => {
  answers = { ...accepting(), 'POST /repos/acme/shop/git/refs': [422, { message: 'Repository rule violations found' }] };
  const { failed, log } = await propose();
  assert.ok(failed);
  assert.match(log, /Repository rule violations found/);
  assert.equal(calls.length, 2, 'and does not try another name');
});

test('propose builds on the latest commit, unless somebody has changed the same file', async (context) => {
  const cases = {
    'only other files have changed': ['ahead', [{ filename: '.github/workflows/ci.yml' }, { filename: 'src/other.js' }], true],
    'the same file has changed': ['ahead', [{ filename: '.github/workflows/ci.yml' }, { filename: 'src/cart.js' }], false],
    'the file has a new name': ['ahead', [{ filename: 'src/basket.js', previous_filename: 'src/cart.js' }], false],
    'too much has changed to tell': ['ahead', Array.from({ length: 300 }, (_, index) => ({ filename: `${index}` })), false],
    'the history was rewritten': ['diverged', [], false],
  };
  for (const [name, [status, files, latest]] of Object.entries(cases)) {
    await context.test(name, async () => {
      calls = [];
      let older;
      const compare = (_, __, url) => { older = url.match(/compare\/(\w+)\.\.\.newer/)[1]; return [200, { status, files }]; };
      answers = new Proxy({ ...accepting(), 'GET /repos/acme/shop/commits/main': [200, { sha: 'newer' }] }, { get: (all, key) => (String(key).includes('/compare/') ? compare : all[key]) });
      for (const folder of ['repo', 'brief', 'work']) rmSync(path.join(home, folder), { recursive: true, force: true });
      const { output, log } = await propose();
      assert.ok(output.url, log);
      assert.equal(body('POST /repos/acme/shop/git/refs').sha, latest ? 'newer' : older);
      assert.equal(body('POST /graphql').variables.input.expectedHeadOid, latest ? 'newer' : older);
    });
  }
});

test('propose explains why GitHub does not allow an older commit', async () => {
  answers = { ...accepting(), 'POST /repos/acme/shop/git/refs': [403, { message: 'Resource not accessible by integration' }] };
  const { failed, log } = await propose();
  assert.ok(failed);
  assert.match(log, /changed a workflow file.*Start it again with "force".*Resource not accessible/);
});

test('propose says so when there is no command for tests', async () => {
  answers = accepting();
  await propose({ CHECK: 'skipped', WITHOUT: '', WITH: '', OLD: '' });
  assert.match(body('POST /repos/acme/shop/pulls').body, /Nothing was tested/);
});

test('propose warns when the old tests do not pass any more', async () => {
  answers = accepting();
  const change = (repo) => { for (const name of ['src/cart.js', 'test/cart.test.js', 'run.sh']) writeFileSync(path.join(repo, name), 'changed\n'); };
  const { output, log } = await propose({ tests: true, change, OLD: 'fail', TEST_COMMAND: 'bash run.sh' });
  assert.ok(output.url, log);
  const text = body('POST /repos/acme/shop/pulls').body;
  assert.match(text, /The tests \*\*fail without the changes to `src\/cart\.js` \(\+1 −1\), and pass with them\*\*/);
  assert.match(text, /\*\*But with the fix, they fail without the changes to `run\.sh` \(new\), `test\/cart\.test\.js` \(\+1 −1\)\.\*\*/);
});

test('in the application itself, a folder "scripts" is nothing special', async () => {
  answers = accepting();
  const { output } = await propose({ COPIED: 'false', change: (repo) => { mkdirSync(path.join(repo, 'scripts')); writeFileSync(path.join(repo, 'scripts/common.mjs'), 'x\n'); } });
  assert.ok(output.url);
});
