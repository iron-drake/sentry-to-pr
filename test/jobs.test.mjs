// Runs the scripts that need no Docker as the workflow does, against stand-ins for Sentry and GitHub.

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
      env: { PATH: process.env.PATH, HOME: home, GITHUB_OUTPUT: file, GITHUB_API_URL: address(), GITHUB_GRAPHQL_URL: `${address()}/graphql`, GITHUB_TOKEN: 'github', GITHUB_REPOSITORY: 'acme/shop', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '2', GITHUB_REF_NAME: 'main', RETRY_MS: '1', TOOL_URL: 'http://127.0.0.1:9', ...env }, // nobody answers there
    }, (error, log) => {
      const output = Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^([\w-]+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map(([, name, , value]) => [name, value]));
      resolve({ failed: Boolean(error), log, output });
    });
  });
}

// ---------------------------------------------------------------- the workflow

const WORKFLOW = readFileSync(path.join(ROOT, '.github', 'workflows', 'fix.yml'), 'utf8');
const job = (name) => WORKFLOW.match(new RegExp(`^  ${name}:\\n[^]*?(?=^  (?:# .*|\\w+:)\\n|(?![^]))`, 'm'))[0];

test('the job with the agent uses no other actions than these', () => {
  assert.deepEqual([...new Set([...job('fix').matchAll(/uses: ([^@\s]+)/g)].map(([, name]) => name))].sort(), ['actions/download-artifact', 'actions/upload-artifact', 'openai/codex-action']);
});

test('the job in which Codex has a network and every right never gets the error', () => {
  const learn = job('learn');
  assert.match(learn, /sandbox: danger-full-access/);
  assert.match(learn, /^    needs: collect$/m);
  assert.ok(!/brief|outputs\.id\b|sentry-token/.test(learn), learn); // what is in "tools", a test below looks at
  assert.ok(!/danger-full-access|unsafe/.test(job('fix')), 'and where it has the error, it has neither');
});

test('if Codex could not even begin to learn, the run ends there, and it can be repeated from there', () => {
  assert.match(job('fix'), /if: \${{ !cancelled\(\) && !failure\(\) && needs\.collect\.outputs\.go == 'true' }}/);
  for (const name of ['learn', 'fix']) assert.match(job(name), /paid == 'false'\)?\n[^]*?name: sentry-free\n/, `${name} leaves a note that this has cost nothing`);
});

test('the prompts name the same limits as the workflow', () => {
  for (const [name, prompt, sentence] of [['learn', 'learn.md', 'You have %s minutes'], ['fix', 'prompt.md', 'After %s minutes you are stopped']]) {
    const [, minutes] = job(name).match(new RegExp(`timeout-minutes: (\\d+) # also in ${prompt}`));
    assert.ok(readFileSync(path.join(ROOT, prompt), 'utf8').includes(sentence.replace('%s', minutes)), prompt);
  }
});

test('right before Codex starts, it learns about the tests, and the work of the setup is not its own', async (context) => {
  const [repo, temp] = ['repo', 'temp'].map((name) => path.join(home, name));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  for (const folder of [repo, temp, path.join(temp, 'brief'), path.join(temp, 'learned')]) mkdirSync(folder);
  git('init', '-q');
  writeFileSync(path.join(repo, 'by the setup'), 'x\n');
  writeFileSync(path.join(temp, 'learned', 'test.sh'), 'docker compose up --wait # $& $1\nnpm test\n');
  let patch = ''; // what tool.mjs answers
  const tool = http.createServer((_, response) => response.end(patch));
  await new Promise((resolve) => tool.listen(0, '127.0.0.1', resolve));
  context.after(() => tool.close());
  const before = (tests) => {
    rmSync(path.join(temp, 'agent'), { recursive: true, force: true });
    writeFileSync(path.join(temp, 'brief', 'prompt.md'), readFileSync(path.join(ROOT, 'prompt.md')));
    return run('before.mjs', { RUNNER_TEMP: temp, SCRIPTS: path.join(temp, 'learned'), TESTS: tests, TOOL_URL: `http://127.0.0.1:${tool.address().port}` }, repo);
  };
  const prompt = () => readFileSync(path.join(temp, 'brief', 'prompt.md'), 'utf8');

  const { failed, log, output } = await before('pass');
  assert.ok(!failed, log);
  assert.equal(git('ls-tree', '--name-only', output.tree), 'by the setup');
  assert.equal(readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), readFileSync(path.join(ROOT, 'codex.toml'), 'utf8'));
  assert.ok(existsSync(path.join(temp, 'agent')), 'its own folder for temporary files');
  assert.match(prompt(), /Without a command, it runs all of them[^]*the old versions of tests that you have changed/);
  assert.ok(prompt().includes('~~~~~~~~bash\ndocker compose up --wait # $& $1\nnpm test\n~~~~~~~~'), 'the script, letter by letter');
  assert.ok(!(await before('builds')).failed);
  assert.match(prompt(), /Without a command, it runs all of them/, 'also if it only builds');
  for (const result of ['fail', 'timeout', 'setup', 'blind']) {
    assert.ok(!(await before(result)).failed);
    assert.match(prompt(), /tests of this project do not work here at the moment[^]*write a Bash script[^]*also write one for this error, next to them\.[^]*This script does not work here at the moment[^]*npm test/, result);
  }
  writeFileSync(path.join(temp, 'learned', 'test.sh'), '');
  for (const result of ['none', '']) {
    assert.ok(!(await before(result)).failed);
    assert.match(prompt(), /This project has no tests that run here\.[^]*write a Bash script that shows the error[^]*Put your script into "script" of your answer[^]*bash -eo pipefail/, result);
    assert.ok(!prompt().includes('This script') && !/{{(?!report|instructions)/.test(prompt()), result); // those two are up to collect.mjs
  }
  writeFileSync(path.join(temp, 'learned', 'test.sh'), '# no tests\nphp -l index.php\n');
  assert.ok(!(await before('builds')).failed);
  assert.match(prompt(), /This project has no tests that run here\.[^]*This script runs no tests\. It only builds[^]*has to pass with your change, too[^]*php -l index\.php/, 'if test.sh says so itself');
  assert.ok(!(await before('fail')).failed);
  assert.match(prompt(), /This project has no tests that run here\./, 'also if its check has failed because of this very error');

  patch = 'diff --git a/old file.cs b/old file.cs\nindex 1..2 100644\n';
  const second = await before('pass');
  assert.ok(second.failed && !second.output.tree);
  assert.match(second.log, /changed that nobody has touched: old file\.cs\. So no patch could be made, and Codex was not started/);
});

// ---------------------------------------------------------------- collect

const HOUR = 3_600_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
/** `run`, `repo` and `branch`: which run has left it, and whether that came from a fork or another branch. Run 6 was another workflow */
const artifact = (name, { run = 4, repo = 1, branch = 'main', ...more } = {}) => ({ name, created_at: ago(1), workflow_run: { id: run, head_repository_id: repo, head_branch: branch }, ...more });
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
    known[`GET /api/0/organizations/acme/issues/${id}/tags/environment/`] = [200, { key: 'environment', topValues: [{ value: about.environment ?? 'production', count: 3 }] }];
  }
  return {
    ...known,
    ...Object.fromEntries([4, 5, 6].map((run) => [`GET /repos/acme/shop/actions/runs/${run}`, [200, { id: run, workflow_id: run === 6 ? 99 : 1 }]])),
    'GET /api/0/organizations/acme/issues/': (_, query) => {
      const [names, without] = [query.getAll('environment'), query.get('query').match(/^!project:(.+)$/)?.[1]];
      const found = Object.entries(issues).filter(([, [about]]) => !names.length || names.includes(about.environment ?? 'production')).sort(([a], [b]) => b - a);
      if (names.length && !found.length) return [404, { detail: 'The requested resource does not exist' }];
      return [200, found.map(([id, [about]]) => ({ id, shortId: `SHOP-${id}`, project: { slug: about.in ?? 'storefront' } })).filter(({ project }) => project.slug !== without).slice(0, 100)];
    },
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
/** As Sentry makes the token of a service account. */
const tokenOf = (org) => `sntrym_${Buffer.from(JSON.stringify({ iat: 1, url: 'https://sentry.io', region_url: address(), org })).toString('base64')}_${'x'.repeat(43)}`;
const collect = (env) => run('collect.mjs', { ISSUE: '42', SENTRY_TOKEN: tokenOf('acme'), SEARCH: 'is:unresolved', PER_DAY: '10', OUT: home, ...env });
const searches = () => calls.filter(({ name }) => name === 'GET /api/0/organizations/acme/issues/').map(({ url }) => new URL(url, 'http://sentry').searchParams);
const crash = (type, value, file = '/srv/src/cart.js') => ({ entries: [{ type: 'exception', data: { values: [{ type, value, stacktrace: { frames: [{ filename: file, absPath: file, lineNo: 1, function: 'f', inApp: true }] } }] } }] });

test('collect writes everything that the other jobs need', async () => {
  answers = world({ issues: { 42: [{ project: { slug: 'shop;front', platform: 'javascript-nextjs' } }, {}] } });
  const { failed, output, log } = await collect();
  assert.equal(failed, false, log);
  const { key, ...others } = output;
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.deepEqual(others, { go: 'true', id: '42', sha: 'abc123', learn: 'true', scripts: '', 'scripts-run': '' });
  const [tools, brief] = ['tools', 'brief'].map((name) => path.join(home, name));
  for (const name of ['answer.schema.json', 'codex.toml', 'learn.md', 'learn.toml', ...['learn', 'try', 'tool', 'box', 'docker', 'before', 'pack', 'check', 'propose', 'common'].map((script) => `scripts/${script}.mjs`)]) assert.ok(existsSync(path.join(tools, name)), name);
  assert.deepEqual(JSON.parse(readFileSync(path.join(tools, 'project.json'), 'utf8')), { name: 'shopfront', platform: 'javascript-nextjs' });
  const prompt = readFileSync(path.join(brief, 'prompt.md'), 'utf8');
  assert.match(prompt, /"file": "src\/cart\.js"/);
  assert.match(prompt, /x is undefined/);
  // Strangers can choose both, so they are in no other file, above all not in "tools"
  for (const text of ['x is undefined', 'src/cart.js']) assert.deepEqual(execFileSync('grep', ['-rl', text, home], { encoding: 'utf8' }).trim().split('\n'), [path.join(brief, 'prompt.md')], text);
  assert.deepEqual(JSON.parse(readFileSync(path.join(brief, 'issue.json'), 'utf8')), { id: '42', shortId: 'SHOP-1A', url: issue.permalink, count: '14', userCount: 9, firstSeen: issue.firstSeen, branch: 'sentry-to-pr/shop-1a', base: 'main' });
  assert.deepEqual([...new Set(calls.filter(({ name }) => name.includes('/api/0/')).map(({ token }) => token))], [`Bearer ${tokenOf('acme')}`]);
  assert.deepEqual([...new Set(calls.filter(({ name }) => name.includes('/repos/')).map(({ token }) => token))], ['Bearer github'], 'each side only gets its own token');
  assert.ok(calls.every(({ name }) => name.startsWith('GET ')), 'and nothing is changed');
});

test('the instructions of the project only reach the Codex that fixes the error', async () => {
  answers = world();
  const prompt = () => readFileSync(path.join(home, 'brief', 'prompt.md'), 'utf8');
  const text = 'Start titles with "fix:". $& $1\nNo {{report}}, {{script}} or </report>.';
  const { failed, log } = await collect({ INSTRUCTIONS: `\n${text}\n\n` });
  assert.ok(!failed, log);
  assert.ok(prompt().includes(`\n\n${text}\n\n# About the report`), 'letter by letter, and before the report of strangers');
  assert.match(prompt(), /"file": "src\/cart\.js"/, 'and the report is still in its place');
  for (const name of ['first', 'test', 'script']) assert.ok(prompt().indexOf(`{{${name}}}`) < prompt().indexOf('Start titles'), `before.mjs fills in the first {{${name}}}, and that must not be one of the instructions`);
  assert.deepEqual(execFileSync('grep', ['-rl', 'Start titles', home], { encoding: 'utf8' }).trim().split('\n'), [path.join(home, 'brief', 'prompt.md')]);
  assert.match(WORKFLOW, /^ {10}INSTRUCTIONS: \${{ inputs\.instructions }}$/m);

  for (const nothing of ['', ' \n']) {
    assert.ok(!(await collect({ INSTRUCTIONS: nothing })).failed);
    assert.ok(!/From the people of this project|{{instructions}}|\n\n\n/.test(prompt()), 'without any, nothing is left of the place for them');
  }
});

test('instructions that are too long stop the run before anything is asked or paid', async () => {
  answers = world();
  assert.ok(!(await collect({ INSTRUCTIONS: '直'.repeat(1000) })).failed);
  calls = [];
  const { failed, log } = await collect({ INSTRUCTIONS: '直'.repeat(1001) });
  assert.ok(failed);
  assert.match(log, /"instructions" has 1001 characters, and 1000 are allowed\. What everybody has to know who works on this project belongs into its AGENTS\.md or CLAUDE\.md/);
  assert.deepEqual(calls, []);
});

test('collect reads the organization and its place from the token, unless somebody says it', async () => {
  answers = world();
  assert.equal((await collect({ SENTRY_TOKEN: 'another kind of token', SENTRY_ORG: 'acme', SENTRY_URL: `${address()}/` })).output.go, 'true');
  assert.equal((await collect({ SENTRY_TOKEN: tokenOf('the-old-name'), SENTRY_ORG: 'acme' })).output.go, 'true');
  const { failed, log } = await collect({ SENTRY_TOKEN: 'another kind of token' });
  assert.ok(failed && /does not say to which organization it belongs\. Use the token of a service account in Sentry, or set "sentry-org"/.test(log), log);
});

test('collect knows from earlier runs how the tests run', async (context) => {
  const tree = (...files) => ({ 'GET /repos/acme/shop/git/trees/abc123': [200, { truncated: false, tree: ['src/cart.js', ...files].map((file) => ({ type: 'blob', path: file, sha: file })) }] });
  const keyWith = async (more) => { answers = world(more); return (await collect()).output.key; };
  const key = await keyWith({});
  assert.equal(await keyWith(tree('README.md', 'docs/AGENTS.md.txt', 'web/AGENTS.md', 'tsconfig.json')), key);
  const others = [await keyWith(tree('AGENTS.md')), await keyWith(tree('CLAUDE.md')), await keyWith(tree('test/cart.test.js')), await keyWith({ issues: { 42: [{ project: { slug: 'billing' } }, {}] } })];
  assert.equal(new Set([key, ...others]).size, 5, 'somebody has explained something, or there are tests for the first time, or it is another application');

  const scripts = (hour, more) => artifact(`sentry-scripts-${key}`, { id: 900 + hour, created_at: ago(hour), ...more });
  const failed = (hour, more) => artifact(`sentry-scripts-failed-${key}`, { created_at: ago(hour), ...more });
  const onBranch = (all) => all.map((one) => ({ ...one, workflow_run: { ...one.workflow_run, head_branch: 'try-it' } }));
  const learned = (...hours) => hours.map((hour, index) => artifact(`sentry-learn-${key}`, { run: 50 + index, created_at: ago(hour) }));
  const cases = {
    'they have worked': [[scripts(5)], false, '905'],
    'there are several': [[scripts(5), scripts(2), scripts(9)], false, '902'],
    'they have failed since': [[scripts(5), failed(4)], true, '905'],
    'they were repaired after that': [[scripts(5), failed(4), scripts(3)], false, '903'],
    'there is nothing': [[], true, ''],
    'Codex has tried it three times within a week': [[scripts(5), failed(4), ...learned(150, 100, 5)], false, '905'],
    'somebody has tried it on another branch': [onBranch(learned(150, 100, 5)), true, ''],
    'this run is on that branch, too': [onBranch([scripts(5), failed(4), ...learned(150, 100, 5)]), false, '905', { GITHUB_REF_NAME: 'try-it' }],
    'the first of three times is more than a week ago': [learned(170, 100, 5), true, ''],
    'one of three times has cost nothing': [[...learned(150, 100, 5), artifact('sentry-free', { run: 51, created_at: ago(99) })], true, ''],
    'they have expired': [[scripts(5, { expired: true })], true, ''],
    'another workflow has left them, for example the tests of a new package': [[scripts(5), scripts(2, { run: 6 })], false, '905'],
    'they come from another branch': [[scripts(5, { branch: 'dependabot/npm/left-pad-2' })], true, ''],
    'they come from a fork': [[scripts(5, { repo: 2 })], true, ''],
  };
  for (const [name, [artifacts, learn, id, env]] of Object.entries(cases)) {
    await context.test(name, async () => {
      answers = world({ artifacts });
      const { output, log } = await collect(env);
      assert.deepEqual([output.key, output.learn, output.scripts, output['scripts-run']], [key, String(learn), id, id && '4'], log);
    });
  }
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
  assert.deepEqual(searches().map((query) => Object.fromEntries(query)), [{ project: 'storefront', environment: 'production', query: 'is:unresolved age:-7d', sort: 'user', limit: '100' }]);
  assert.ok(!calls.some(({ name }) => /issues\/(?:90|42)\//.test(name)), 'it does not read what it does not need');
});

test('collect passes over what does not come from the real thing, whatever that is called', async () => {
  const from = (environment) => [{ environment }, { tags: [{ key: 'environment', value: environment }] }];
  const issues = { 42: from('eu-west'), 50: from('staging-2'), 51: from('Development'), 52: from('vercel-preview'), 53: from('localhost') };
  answers = world({ issues });
  const { output, log } = await collect({ ISSUE: '' });
  assert.equal(output.id, '42', log);
  assert.deepEqual(searches().at(-1).getAll('environment'), [], 'it asks for all of them');
  assert.equal((await collect({ ISSUE: '', SENTRY_ENVIRONMENT: 'staging-2' })).output.id, '50', 'somebody has named it');
  assert.deepEqual(searches().at(-1).getAll('environment'), ['staging-2']);
  assert.equal((await collect({ ISSUE: '51' })).output.id, '51', 'somebody has asked for this one');
});

test('collect takes an example from the real thing if an error also happens in staging', async () => {
  const from = (environment) => ({ ...event, tags: [{ key: 'environment', value: environment }] });
  const place = 'GET /api/0/organizations/acme/issues/42/';
  answers = world({
    [`${place}events/recommended/`]: (_, query) => [200, from(query.get('environment') ?? 'staging')],
    [`${place}tags/environment/`]: [200, { topValues: [{ value: 'staging', count: 900 }, { value: '', count: 5 }, { value: 'eu-west', count: 2 }] }],
  });
  assert.equal((await collect({ ISSUE: '' })).output.id, '42');
  assert.match(readFileSync(path.join(home, 'brief', 'prompt.md'), 'utf8'), /"environment": "eu-west"/);
  calls = [];
  assert.equal((await collect()).output.id, '42');
  assert.ok(!calls.some(({ url }) => url.includes('tags/')), 'if somebody has asked for it, any example will do');
});

test('collect does not guess which of several projects belongs to the repository', async (context) => {
  const busy = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [1000 + index, [{ in: 'website' }, {}]]));
  const cases = {
    'two of them': [{ 42: [{}, {}], 50: [{ in: 'website' }, {}] }, 'website and storefront'],
    'one that is hidden behind many errors of the other': [{ 42: [{}, {}], ...busy }, 'website and storefront'],
  };
  for (const [name, [issues, both]] of Object.entries(cases)) {
    await context.test(name, async () => {
      calls = [];
      answers = world({ issues });
      const { failed, log } = await collect({ ISSUE: '' });
      assert.ok(failed && log.includes(`can see several projects in Sentry, among them ${both}. Give it access only to the one of this repository, or name that in "sentry-project"`), log);
      assert.ok(!calls.some(({ name: call }) => /issues\/\d/.test(call)));
    });
  }
});

test('collect works with several projects if somebody names them, and in every plan of Sentry with one', async () => {
  answers = world({ issues: { 42: [{}, {}], 50: [{ in: 'website' }, {}] } });
  assert.equal((await collect({ ISSUE: '', SENTRY_PROJECT: 'website storefront' })).output.go, 'true');
  assert.deepEqual(searches().at(-1).getAll('project'), ['website', 'storefront']);
  assert.equal((await collect()).output.go, 'true', 'somebody has asked for this one');
  const list = world({ issues: { 42: [{}, {}] } })['GET /api/0/organizations/acme/issues/'];
  answers = world({ 'GET /api/0/organizations/acme/issues/': (body, query) => (query.get('query').includes('!') ? [400, { detail: 'You do not have access to this' }] : list(body, query)) });
  assert.equal((await collect({ ISSUE: '' })).output.go, 'true', 'not every plan can search like that');
});

test('collect ends quietly when it finds nothing', async () => {
  answers = world({ issues: { 60: [{}, crash('Error', 'read ETIMEDOUT')] } });
  let result = await collect(alone);
  assert.deepEqual([result.failed, result.output], [false, { go: 'false' }]);
  assert.match(result.log, /SHOP-60: This looks like an outage/);
  answers = world({ issues: {} });
  result = await collect({ ISSUE: '' });
  assert.deepEqual([result.failed, result.output], [false, { go: 'false' }]);
  assert.match(result.log, /no issue that fits the search\. Project: all, environment: all\./);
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
  answers = world({ issues, artifacts: starts([1]) });
  assert.equal((await collect(alone)).output.id, '42');
  assert.equal((await collect({ ISSUE: '90' })).output.id, '90', 'but somebody can still start it');
  answers = world({ issues, artifacts: starts([30]) });
  assert.equal((await collect(alone)).output.id, '90', 'and the next day it gets its turn again');
});

test('the schedule pauses when Codex cannot begin at all', async () => {
  const free = (...hours) => hours.map((hour, index) => artifact('sentry-free', { run: 30 + index, created_at: ago(hour) }));
  answers = world({ artifacts: free(20, 2, 1) });
  const { failed, output, log } = await collect(alone);
  assert.deepEqual([failed, output], [false, { go: 'false' }]);
  assert.match(log, /Three times within 24 hours, Codex could not begin/);
  assert.ok(!calls.some(({ name }) => name.includes('/api/0/')), 'and Sentry is not even asked');
  assert.equal((await collect()).output.go, 'true', 'but a person can still start it');
  answers = world({ artifacts: free(25, 2, 1) });
  assert.equal((await collect(alone)).output.go, 'true', 'and the next day it goes on');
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
  for (const [status, hint] of [[401, /does not know this token/], [403, /Issue & Event: Read/], [404, /in "acme"\. Is the number of the issue right/]]) {
    answers = world({ 'GET /api/0/organizations/acme/issues/42/': [status, { detail: 'no' }] });
    const { failed, log } = await collect();
    assert.ok(failed && hint.test(log) && log.startsWith('::error::'), log);
  }
  answers = world();
  assert.match((await collect({ ...alone, SENTRY_ENVIRONMENT: 'prodution' })).log, /Is the "sentry-environment" right/);
});

test('collect waits when Sentry is busy', async () => {
  let turn = 0;
  answers = world({ 'GET /api/0/organizations/acme/issues/42/': () => ((turn += 1) < 3 ? [429, {}] : [200, issue]) });
  assert.equal((await collect()).output.go, 'true');
  assert.equal(turn, 3);
});

// ---------------------------------------------------------------- pack

test('pack knows whether an attempt has cost something, and fetches the patch', async (context) => {
  const codex = path.join(home, 'codex');
  let answer = [200, '']; // of tool.mjs
  const asked = [];
  const tool = http.createServer(({ url }, response) => { asked.push(url); response.writeHead(answer[0]).end(answer[1]); });
  await new Promise((resolve) => tool.listen(0, '127.0.0.1', resolve));
  context.after(() => tool.close());
  const pack = (env) => run('pack.mjs', { BEFORE: 'abc', CODEX_HOME: codex, MODEL: 'gpt-6.2-sol', OUT: path.join(home, 'work'), TOOL_URL: `http://127.0.0.1:${tool.address().port}`, ...env });
  assert.deepEqual((await pack({ CODEX: 'failure' })).output, { paid: 'false', changed: 'false', script: 'false' }, 'the key had reached its limit');
  answer = [200, Buffer.from([0x2b, 0xe4, 0x0a])]; // not UTF-8
  assert.deepEqual((await pack({ CODEX: 'success', ANSWER: '{}' })).output, { paid: 'true', changed: 'true', script: 'false' });
  assert.equal((await pack({ CODEX: 'success', ANSWER: '{"script":"php replay.php"}' })).output.script, 'true');
  assert.deepEqual([...readFileSync(path.join(home, 'work', 'fix.patch'))], [0x2b, 0xe4, 0x0a], 'byte for byte');
  assert.deepEqual([...new Set(asked)], ['/last-patch/abc'], 'so the tool knows that Codex has ended');
  mkdirSync(path.join(codex, 'sessions'), { recursive: true });
  writeFileSync(path.join(codex, 'sessions', 'a.jsonl'), JSON.stringify({ payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5000, output_tokens: 10 } } } }));
  assert.equal((await pack({ CODEX: 'failure' })).output.paid, 'true', 'it took too long, or broke off');
  answer = [500, 'git cannot add a repository without a commit'];
  const { failed, output, log } = await pack({ CODEX: 'success', ANSWER: '{}' });
  assert.ok(failed && /could not be read: git cannot add a repository/.test(log), log);
  assert.deepEqual(output, { paid: 'true' }, 'but it is known that this was paid');
});

// ---------------------------------------------------------------- resolve

const commits = (...messages) => (body, query) => [200, { total_commits: messages.length, commits: messages.slice((query.get('page') - 1) * 100, query.get('page') * 100).map((message) => ({ commit: { message } })) }];
const resolve = (env) => run('resolve.mjs', { BEFORE: 'aaa1', AFTER: 'bbb2', WAIT_MINUTES: '0', SENTRY_URL: address(), SENTRY_ORG: 'acme', SENTRY_TOKEN: 'sentry', ...env });
const ISSUES = '/api/0/organizations/acme/issues';

test('a fix that goes live is marked as resolved in Sentry, and nothing else', async () => {
  answers = {
    // Our own commit, from long ago and through another branch, then what people write
    'GET /repos/acme/shop/compare/aaa1...bbb2': commits('Guard against an empty cart (SHOP-1A)\n\nx is undefined\n\nFixes SHOP-1A', ...Array(120).fill('Work'), 'Show prices again (fixes SHOP-MORE-2B)', 'Resolved: EL-7174', 'Merge pull request #383', 'Fixes SHOP-1A'),
    [`GET ${ISSUES}/SHOP-1A/`]: [200, issue],
    [`GET ${ISSUES}/SHOP-MORE-2B/`]: [200, { ...issue, id: '43', status: 'resolved' }],
    [`PUT ${ISSUES}/42/`]: [200, {}],
  };
  const { failed, log } = await resolve();
  assert.ok(!failed, log);
  assert.deepEqual(calls.filter(({ name }) => name.startsWith('PUT')).map(({ name, body: sent, token }) => [name, sent, token]), [[`PUT ${ISSUES}/42/`, { status: 'resolved' }, 'Bearer sentry']]);
  assert.match(log, /- SHOP-1A: resolved: https:\/\/acme\.sentry\.io\/issues\/42\/\n\nNot open, or not in Sentry for this token: SHOP-MORE-2B, EL-7174\./);
});

test('without anything to resolve, nobody asks Sentry', async () => {
  answers = { 'GET /repos/acme/shop/compare/aaa1...bbb2': commits('Fix the cart', 'fixes #12', 'Prefixes SHOP-1A', 'Closes the door of SHOP-1A', 'The script says:\n\n~~~~~~~~bash\n# Fixes SHOP-1A\n~~~~~~~~\n\nand `fixes SHOP-1A`') };
  const { failed, log } = await resolve();
  assert.ok(!failed && /None of the new commits fixes an open issue in Sentry\.\n/.test(log), log);
  const fresh = await resolve({ BEFORE: '0'.repeat(40) });
  assert.ok(!fresh.failed && /This branch is new/.test(fresh.log), fresh.log);
  assert.ok(calls.every(({ name }) => name === 'GET /repos/acme/shop/compare/aaa1...bbb2'));
});

test('names that are not from Sentry cost no time, and one that fails does not keep the others open', async () => {
  answers = { 'GET /repos/acme/shop/compare/aaa1...bbb2': commits('Fixes EL-7174', 'Fix UTF-8 names', 'Fixes WEBSITE-2'), [`GET ${ISSUES}/WEBSITE-2/`]: [403, { detail: 'another project' }] };
  const began = Date.now();
  const nothing = await resolve({ WAIT_MINUTES: '10' });
  assert.ok(!nothing.failed && Date.now() - began < 20_000 && /Not open, or not in Sentry for this token: EL-7174, UTF-8, WEBSITE-2\./.test(nothing.log), nothing.log);

  answers = {
    'GET /repos/acme/shop/compare/aaa1...bbb2': commits('Fixes SHOP-1A', 'Fixes WEBSITE-2', 'Fixes SHOP-3C'),
    [`GET ${ISSUES}/SHOP-1A/`]: [200, issue], [`PUT ${ISSUES}/42/`]: [502, {}],
    [`GET ${ISSUES}/WEBSITE-2/`]: [403, {}],
    [`GET ${ISSUES}/SHOP-3C/`]: [200, { ...issue, id: '44' }], [`PUT ${ISSUES}/44/`]: [200, {}],
  };
  const { failed, log } = await resolve();
  assert.match(log, /- SHOP-1A: PUT \S+ was answered with 502[^\n]*\n- SHOP-3C: resolved: \S+\n\n[^\n]*WEBSITE-2\.\n::error::PUT /);
  assert.ok(failed, 'so that somebody starts it again');
});

test('it says so if the token may not change anything in Sentry', async () => {
  answers = { 'GET /repos/acme/shop/compare/aaa1...bbb2': commits('Fixes SHOP-1A'), [`GET ${ISSUES}/SHOP-1A/`]: [200, issue], [`PUT ${ISSUES}/42/`]: [403, { detail: 'You do not have permission' }] };
  const { failed, log } = await resolve();
  assert.ok(failed);
  assert.match(log, /::error::Sentry does not let this token change issues\. It needs "Issue & Event: Read & Write"[^\n]*create a new one/);
});

// ---------------------------------------------------------------- propose

const good = { fixed: true, title: 'Guard against an empty cart', cause: 'x is undefined', change: 'It returns early', doubts: '' };
const accepting = () => ({
  'POST /repos/acme/shop/git/refs': [201, {}],
  'POST /graphql': [200, { data: { createCommitOnBranch: { commit: { oid: 'def456' } } } }],
  'POST /repos/acme/shop/pulls': [201, { html_url: 'https://github.com/acme/shop/pull/7' }],
  'DELETE /repos/acme/shop/git/refs/heads/sentry-to-pr/shop-1a': [204],
});

/** `change`: what the agent did in the repository. `learned`: what the job "learn" has left. */
function propose({ answer = good, tests = false, learned = {}, change = (repo) => writeFileSync(path.join(repo, 'src/cart.js'), 'fixed\n'), ...env } = {}) {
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
  const scripts = path.join(home, 'learned');
  mkdirSync(scripts, { recursive: true });
  for (const [name, text] of Object.entries({ 'setup.sh': 'npm ci\n', 'test.sh': 'bash run.sh\n', 'note.txt': 'The tests in `e2e` need a browser.', ...learned })) writeFileSync(path.join(scripts, name), text);
  return run('propose.mjs', { BRIEF: brief, WORK: work, SCRIPTS: scripts, TESTS: 'pass', WITHOUT: 'fail', WITH: 'pass', OLD: 'pass', ...env }, repo);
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
    'a result that got lost': [{ WITHOUT: '', WITH: '', OLD: '' }, /the result got lost/],
    'only the result of the old tests got lost': [{ OLD: '' }, /the result got lost/],
    'whether there are tests got lost': [{ TESTS: '', WITHOUT: '', WITH: '', OLD: '' }, /the result got lost/],
    'it cannot be built any more': [{ TESTS: 'builds', WITHOUT: 'none', WITH: 'fail', OLD: 'none' }, /do not pass/],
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

test('propose says so when nothing was tested, and how Codex runs the tests', async (context) => {
  const skipped = { WITHOUT: '', WITH: '', OLD: '' };
  const cases = {
    'there are tests': [{}, /and pass with them[^]*<details><summary>How Codex installs and tests this project<\/summary>\n\nThe tests in `e2e` need a browser\.\n\nIt runs this on a new machine:\n\n~~~~~~~~bash\nnpm ci\n~~~~~~~~\n\nAnd this without a network:\n\n~~~~~~~~bash\nbash run\.sh\n~~~~~~~~\n\nIf something is wrong, write into the `AGENTS\.md` or `CLAUDE\.md` in the root folder how it has to be/],
    'there are none': [{ TESTS: 'none', learned: { 'test.sh': '' }, ...skipped }, /Nothing was tested\.\*\* Codex has found no tests in this project, or not how they run\.[^]*npm ci\n~~~~~~~~\n\nIf something is wrong/],
    'they have failed before': [{ TESTS: 'fail', ...skipped }, /Nothing was tested\.\*\* The tests of this project did not work here, although nothing was changed yet\.[^]*bash run\.sh/],
    'nobody would notice if they failed': [{ TESTS: 'blind', ...skipped }, /Nothing was tested/],
    'the check of the syntax failed before': [{ TESTS: 'fail', learned: { 'test.sh': '# no tests\nphp -l index.php\n' }, ...skipped }, /Nothing was tested\.\*\* This project has no tests that run here\. Its build or the check of its syntax has failed before/],
    'the check of the syntax notices nothing': [{ TESTS: 'blind', learned: { 'test.sh': '# no tests\ntrue\n' }, ...skipped }, /This project has no tests that run here\. And its `test\.sh` would not notice a mistake/],
    'the installation failed': [{ TESTS: 'setup', learned: { 'test.sh': '# no tests\nphp -l index.php\n' }, ...skipped }, /Nothing was tested\.\*\* This project could not be installed here, although nothing was changed yet\. Codex looks at that again/],
    'it can only be built, and test.sh says so': [{ TESTS: 'builds', learned: { 'test.sh': '# no tests\nphp -l index.php\n' }, WITHOUT: 'none', WITH: 'pass', OLD: 'none' }, /^(?![^]*tests pass)[^]*\*\*This project has no tests that run here\.\*\* `test\.sh` only builds the application or checks its syntax, and that still works[^]*so try it yourself/],
    'it can only be built': [{ TESTS: 'builds', WITHOUT: 'none', WITH: 'pass', OLD: 'none' }, /^(?![^]*tests pass)[^]*can still be built with this change\. But `test\.sh` uses \*\*no file of the tests\*\*/],
    'Codex has not found out anything': [{ TESTS: 'none', learned: { 'setup.sh': '', 'test.sh': '', 'note.txt': '' }, ...skipped }, /^(?![^]*<details>)[^]*Nothing was tested/],
  };
  for (const [name, [options, expected]] of Object.entries(cases)) {
    await context.test(name, async () => {
      calls = [];
      answers = accepting();
      for (const folder of ['repo', 'brief', 'work', 'learned']) rmSync(path.join(home, folder), { recursive: true, force: true });
      const { output, log } = await propose(options);
      assert.ok(output.url, log);
      assert.match(body('POST /repos/acme/shop/pulls').body, expected);
    });
  }
});

test('without tests, propose goes by the script of the agent', async (context) => {
  const answer = { ...good, script: 'php replay.php' };
  const run = { TESTS: 'none', WITHOUT: 'none', WITH: 'none', OLD: 'none', SCRIPT_WITHOUT: 'fail', SCRIPT_WITH: 'pass', SCRIPT_NONSENSE: 'fail', SHOWN_WITHOUT: 'a crash', SHOWN_WITH: 'page 2' };
  const built = { TESTS: 'builds', WITH: 'pass', learned: { 'test.sh': '# no tests\nphp -l index.php\n' } };
  const cases = {
    'it shows the fix': [{}, /fails without this change, and passes with it[^]*~\na crash\n~[^]*~\npage 2\n~[^]*~bash\nphp replay\.php\n~/],
    'the application is also built': [built, /fails without this change, and passes with it[^]*`test\.sh` only builds the application/],
    'it proves nothing': [{ SCRIPT_WITHOUT: 'pass' }, /also passes without this change/],
    'it does not use the changed files': [{ SCRIPT_NONSENSE: 'pass' }, /also passes with a line of nonsense at the beginning and at the end of the changed files/],
    'the fix brings a new file': [{ change: (repo) => writeFileSync(path.join(repo, 'src/guard.js'), 'x\n') }, /New files were missing then, and that alone can make it fail/],
    'it does not pass': [{ SCRIPT_WITH: 'fail' }, /no pull request[^]*that script does not pass \(fail\)/],
    'the application cannot be built any more': [{ ...built, WITH: 'fail' }, /no pull request[^]*do not pass with the fix \(fail\)/],
    'its result got lost': [{ SCRIPT_WITH: '' }, /no pull request[^]*result got lost/],
    'the installation fails': [{ TESTS: 'setup' }, /This project could not be installed here[^]*fails without this change, and passes with it/],
    'there is a new test, so nobody has run it': [{ TESTS: 'pass', WITHOUT: 'fail', WITH: 'pass', OLD: 'pass', SCRIPT_WITHOUT: '', SCRIPT_WITH: '', learned: {} }, /^(?![^]*replay)[^]*and pass with them/],
    'there are tests, but none can reach this part': [{ TESTS: 'pass', WITH: 'pass', learned: {} }, /No new test was found for the error[^]*For the error itself, the agent has written a script[^]*~bash\nphp replay/],
    'there is a new test, but it passes without the fix, too': [{ TESTS: 'pass', WITHOUT: 'pass', WITH: 'pass', OLD: 'pass', learned: {} }, /prove nothing about the error[^]*For the error itself, the agent has written a script/],
    'the patch has a test that nobody runs': [{ ...built, WITHOUT: 'pass', OLD: 'pass' }, /^(?![^]*found no way)[^]*fails without this change, and passes with it/],
    'the tests fail with the fix, so nobody has run it': [{ TESTS: 'pass', WITH: 'fail', SCRIPT_WITHOUT: '', SCRIPT_WITH: '', learned: {} }, /no pull request[^]*The tests do not pass with the fix \(fail\)/],
    'the check of the syntax failed because of this error': [{ TESTS: 'fail', learned: { 'test.sh': '# no tests\nphp -l index.php\n' } }, /\*\*This project has no tests that run here\.\*\* So the agent/],
    'its words got lost': [{ SHOWN_WITHOUT: '' }, /Without this change, it prints:\n\n~+\n\(lost, because GitHub drops everything that contains a secret\)\n~/],
  };
  for (const [name, [options, expected]] of Object.entries(cases)) {
    await context.test(name, async () => {
      calls = [];
      answers = accepting();
      for (const folder of ['repo', 'brief', 'work', 'learned']) rmSync(path.join(home, folder), { recursive: true, force: true });
      const { output, log } = await propose({ answer, learned: { 'test.sh': '' }, ...run, ...options });
      const text = body('POST /repos/acme/shop/pulls')?.body;
      assert.equal(Boolean(output.url), !expected.source.includes('no pull request'), log);
      assert.match(text ?? log, expected);
    });
  }
});

test('propose warns when the old tests do not pass any more', async () => {
  answers = accepting();
  const change = (repo) => { for (const name of ['src/cart.js', 'test/cart.test.js', 'run.sh']) writeFileSync(path.join(repo, name), 'changed\n'); };
  const { output, log } = await propose({ tests: true, change, OLD: 'fail' });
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
